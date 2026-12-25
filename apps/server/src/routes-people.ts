import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { cachedJson, type Aggregator } from '@muse/cache';
import type { Tmdb } from '@muse/metadata';
import { defaultTemplates, EVENT_TYPES, generateVapidKeys, notify, preview, sampleEvent, testChannel, type ChannelConfig, type EventType, type NotifyEvent, type Template } from '@muse/notify';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { addToBlocklist, notifyHook, qualityLabel, recycle, type NotifyPayload } from './acquire.ts';
import { parse } from '@muse/parser';
import { can, USER_COLS, type User } from './auth.ts';
import { allowedRatings, canAccessWork, capLabel, capTop, overCap, scopeFor, withinCap, withinScope } from './access.ts';
export { allowedRatings, capTop, overCap, withinCap };
import { resolveBin } from './bins.ts';
import { dispatchAutomationHooks } from './hooks.ts';
import { enqueue, getSetting, logActivity, metadataCooldownRemainingMs, raise, setSetting } from './jobs.ts';
import { plexClientId, userPlexToken } from './identity.ts';
import { isPublicIp } from './music-power.ts';
import { sanitizeErrorMessage, sealFields } from './secrets.ts';
import { addToLibrary, saveTmdbRecord, syncEpisodes, upsertWork, type TmdbType } from './library.ts';
import { addAlbum, addArtist, addTrack, COVER, musicBrainz, pickPrimaryRelease } from './music.ts';
import { getRetentionConfig, recycleWork, rescueFromRetention, runRetention, syncLeavingSoonCollections, type RetentionConfig } from './retention.ts';
import { attentionActions } from './routes-core.ts';
import { playUrlFor, redact } from './routes-mediaserver.ts';

type Fetch = typeof fetch;
const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const IMG = 'https://image.tmdb.org/t/p/w500';

// ---------- Notifications ----------
type ChannelRow = { id: string; name: string; kind: string; config: ChannelConfig; event_types: string[]; user_id: string | null; enabled: boolean };

async function eventFor(db: pg.Pool, e: NotifyPayload): Promise<NotifyEvent> {
  const { rows: [w] } = e.workId ? await db.query<{ title: string; year: number | null; kind: string; poster: string | null }>(
    `select w.title, w.year, w.kind, s.payload->>'poster_path' as poster from work w
     left join external_id x on x.work_id = w.id and x.provider = 'tmdb' and x.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = x.namespace and s.value = x.value where w.id = $1`, [e.workId]) : { rows: [] };
  const { rows: [u] } = e.userId ? await db.query<{ username: string }>(`select username from app_user where id = $1`, [e.userId]) : { rows: [] };
  return {
    type: e.type as EventType,
    title: e.title ?? w?.title ?? 'MUSE',
    year: w?.year ?? undefined,
    kind: w?.kind === 'movie' ? 'movie' : w?.kind === 'series' ? 'series' : w ? 'album' : undefined,
    episode: e.episode,
    quality: e.quality,
    message: e.message,
    user: e.user ?? u?.username,
    url: e.url,
    imageUrl: w?.poster ? `${IMG}${w.poster}` : undefined,
  };
}

async function assertSafePushEndpoint(raw: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Invalid push subscription endpoint URL');
  }
  if (u.protocol !== 'https:') throw new Error('Push endpoint must use https://');
  if (u.username || u.password) throw new Error('Push endpoint must not include credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private or local push endpoints are not allowed');
  }
  if (isIP(host)) {
    if (!isPublicIp(host)) throw new Error('Private or local push endpoints are not allowed');
    return u.toString();
  }
  const addrs = await dnsLookup(host, { all: true, verbatim: true }).catch(() => []);
  if (!addrs.length) throw new Error('Could not resolve push endpoint host');
  for (const a of addrs) {
    if (!isPublicIp(a.address)) throw new Error('Private or local push endpoints are not allowed');
  }
  return u.toString();
}

/** Sends an event to every enabled channel subscribed to it. Personal channels only get their owner's request events. */
export async function sendNotification(db: pg.Pool, e: NotifyPayload, f?: Fetch) {
  const { rows } = await db.query<ChannelRow>(`select id, name, kind, config, event_types, user_id, enabled from notification_channel where enabled and $1 = any (event_types)`, [e.type]);
  if (!rows.length) return;
  const event = await eventFor(db, e);
  const templates = (await getSetting<Partial<Record<EventType, Template>>>(db, 'notify.templates')) ?? {};
  let vapidKeys: { publicKey: string; privateKey: string } | undefined;
  for (const ch of rows) {
    if (ch.user_id && ch.user_id !== e.userId) continue;
    try {
      let config = ch.config;
      if (ch.kind === 'webpush' && config.type === 'webpush') {
        await assertSafePushEndpoint(config.subscription.endpoint);
        vapidKeys ??= await vapid(db);
        config = { ...config, vapid: { ...vapidKeys, subject: 'mailto:admin@localhost' } };
      }
      await notify(config, event, templates[event.type], { fetch: f });
    } catch (err) {
      if ((err as { code?: string }).code === 'gone') await db.query(`delete from notification_channel where id = $1`, [ch.id]);
      else await raise(db, { kind: 'notify-failed', tone: 'info', title: `Couldn’t send to ${ch.name}`, detail: (err as Error).message, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `notify:${ch.id}` });
    }
  }
}

// ---------- Requests ----------
/** US certification from TMDB or canonical MuseID details (movies: release_dates, TV: content_ratings, MuseID: certification / muse.certification). */
export function certification(payload: Record<string, unknown>): string | undefined {
  const rd = (payload.release_dates as { results?: { iso_3166_1: string; release_dates: { certification: string }[] }[] } | undefined)?.results;
  const movie = rd?.find((r) => r.iso_3166_1 === 'US')?.release_dates.find((d) => d.certification)?.certification;
  const tv = (payload.content_ratings as { results?: { iso_3166_1: string; rating: string }[] } | undefined)?.results?.find((r) => r.iso_3166_1 === 'US')?.rating;
  const direct = typeof payload.certification === 'string' && payload.certification.trim() ? payload.certification.trim() : undefined;
  const museObj = payload.muse as { certification?: unknown } | undefined;
  const fromMuse = typeof museObj?.certification === 'string' && museObj.certification.trim() ? museObj.certification.trim() : undefined;
  return movie || tv || direct || fromMuse || undefined;
}

export async function quotaLeft(db: pg.Pool, u: User, type: TmdbType): Promise<{ left: number; limit: number; days: number } | undefined> {
  // A household shares its account's quota: managed profiles count against it, so adding profiles adds no requests.
  const account = u.parentId ?? u.id;
  const quota = u.parentId ? (await db.query<{ quota: User['quota'] }>(`select quota from app_user where id = $1`, [account])).rows[0]?.quota : u.quota;
  const q = quota?.[type];
  if (!q?.limit) return undefined;
  const n = (await db.query<{ n: number }>(
    `select count(*)::int as n from request r join work w on w.id = r.work_id
      where r.user_id in (select id from app_user where id = $1 or parent_id = $1) and w.kind = $2 and r.created_at > now() - make_interval(days => $3)`,
    [account, type === 'movie' ? 'movie' : 'series', q.days || 7],
  )).rows[0]!.n;
  return { left: Math.max(q.limit - n, 0), limit: q.limit, days: q.days || 7 };
}

export type RequestRule = {
  id: string;
  name: string;
  priority: number;
  enabled: boolean;
  mediaType: 'movie' | 'tv' | 'music' | null;
  is4k: boolean | null;
  genres: string[];
  languages: string[];
  userIds: string[];
  targetId: string | null;
  targetName?: string | null;
  rootFolderId: string | null;
  rootFolderPath?: string | null;
  autoApprove: boolean | null;
  createdAt: string;
};

type RuleContext = {
  mediaType: 'movie' | 'tv' | 'music';
  is4k?: boolean;
  genres?: string[];
  language?: string | null;
  userId?: string | null;
};

/** Evaluates enabled request override rules in priority order and returns the first match. */
export async function matchRequestRule(db: pg.Pool, ctx: RuleContext): Promise<RequestRule | undefined> {
  const { rows } = await db.query<RequestRule>(
    `select id, name, priority, enabled, media_type as "mediaType", is_4k as "is4k", genres, languages,
       user_ids as "userIds", target_id as "targetId", root_folder_id as "rootFolderId", auto_approve as "autoApprove",
       created_at as "createdAt"
     from request_rule where enabled order by priority asc, created_at asc`,
  );
  const genreSet = new Set((ctx.genres ?? []).map((g) => g.trim().toLowerCase()).filter(Boolean));
  const lang = ctx.language?.trim().toLowerCase() ?? '';
  for (const r of rows) {
    if (r.mediaType && r.mediaType !== ctx.mediaType) continue;
    if (r.is4k !== null && r.is4k !== Boolean(ctx.is4k)) continue;
    if (r.genres.length && !r.genres.some((g) => genreSet.has(g.trim().toLowerCase()))) continue;
    if (r.languages.length && (!lang || !r.languages.some((l) => l.trim().toLowerCase() === lang))) continue;
    if (r.userIds.length && (!ctx.userId || !r.userIds.includes(ctx.userId))) continue;
    return r;
  }
  return undefined;
}

const REQ_SELECT = `
  select r.id, r.status, r.seasons, r.episodes, r.is_4k as "is4k", r.note, r.created_at as "createdAt", r.decided_at as "decidedAt",
         w.id as "workId", w.title, w.year, w.kind, x.value as "tmdbId",
         coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
         s.payload->>'backdrop_path' as "backdropPath",
         w.metadata->>'artistName' as "artistName",
         u.id as "userId", u.username, u.avatar, d.username as "decidedBy"
  from request r join work w on w.id = r.work_id
  left join external_id x on x.work_id = w.id and x.provider = 'tmdb' and x.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = x.namespace and s.value = x.value
  left join app_user u on u.id = r.user_id left join app_user d on d.id = r.decided_by`;

export type RequestBody = { type: TmdbType; tmdbId: number; seasons?: number[]; episodes?: Record<string, number[]>; is4k?: boolean; note?: string };
export type MusicRequestBody = {
  type: 'artist' | 'album' | 'track';
  mbid: string;
  title?: string;
  artistName?: string;
  albumTitle?: string;
  albumMbid?: string;
  year?: number | null;
  note?: string;
};
const out = (code: number, body: unknown) => ({ code, body });
const isMusicKind = (kind: string) => kind === 'artist' || kind === 'album' || kind === 'track';

type RequestSettings = { autoApproveVotes: number };
async function getRequestSettings(db: pg.Pool): Promise<RequestSettings> {
  return {
    autoApproveVotes: 0,
    ...((await getSetting<Partial<RequestSettings>>(db, 'requests.settings')) ?? {}),
  };
}

function normalizeEpisodes(raw?: Record<string, number[]>): Record<string, number[]> {
  if (!raw) return {};
  const cleaned: Record<string, number[]> = {};
  for (const [k, list] of Object.entries(raw)) {
    const s = Number(k);
    if (!Number.isInteger(s) || s < 0 || !Array.isArray(list)) continue;
    const eps = [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b);
    if (eps.length) cleaned[String(s)] = eps;
  }
  return cleaned;
}

/** One click: auto-approvers get it added straight away; everyone else creates a pending request. Shared by the API and watchlist sync. */
export async function createRequest(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  f: Fetch | undefined,
  u: User | undefined,
  body: RequestBody,
  opts: { agg?: Aggregator } = {},
): Promise<{ code: number; body: unknown }> {
  if (!tmdb && !opts.agg) return out(503, { error: 'TMDB key not configured: set TMDB_API_KEY in .env' });
  const { type, tmdbId } = body;
  if (u && !can(u, 'request') && !can(u, `request_${type === 'movie' ? 'movie' : 'tv'}`)) return out(403, { error: 'Your account can’t make requests' });
  if (body.is4k && u && !can(u, 'request_4k')) return out(403, { error: 'Your account can’t request 4K' });
  const path = type === 'movie' ? `/movie/${tmdbId}` : `/tv/${tmdbId}`;
  const query = { append_to_response: type === 'movie' ? 'external_ids,release_dates' : 'external_ids,content_ratings' };
  let details: (Record<string, unknown> & { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string }) | undefined =
    (await db.query<{ payload: Record<string, unknown> & { id?: number } }>(
      `select payload from source_record where provider = 'tmdb' and namespace = $1 and value = $2`,
      [type, String(tmdbId)],
    ).catch(() => ({ rows: [] as { payload: Record<string, unknown> & { id?: number } }[] }))).rows[0]?.payload as (Record<string, unknown> & { id: number }) | undefined;
  let resolvedMuseId: string | null = typeof details?.museId === 'string'
    ? details.museId
    : typeof (details?.muse as { museId?: unknown } | undefined)?.museId === 'string'
      ? String((details!.muse as { museId: string }).museId)
      : null;

  if ((!details || typeof details.id !== 'number') && opts.agg && typeof opts.agg.museResolve === 'function') {
    const mres = await opts.agg.museResolve(
      [{ provider: 'tmdb', namespace: type, value: String(tmdbId), kind: type === 'movie' ? 'movie' : 'series' }],
      { cacheOnly: true },
    ).catch(() => undefined);
    const hit = mres?.items?.[`tmdb:${type}:${tmdbId}`];
    if (hit?.museId) {
      resolvedMuseId = hit.museId;
      const c = hit.canonical;
      details = {
        id: c.ids.tmdb ?? tmdbId,
        museId: hit.museId,
        ...(type === 'movie' ? { title: c.title } : { name: c.title }),
        ...(c.releaseDate ? { release_date: c.releaseDate } : {}),
        ...(c.firstAirDate ? { first_air_date: c.firstAirDate } : {}),
        ...(c.originalLanguage ? { original_language: c.originalLanguage } : {}),
        ...(c.genres?.length ? { genres: c.genres.map((name) => ({ name })) } : {}),
        ...(c.certification ? { certification: c.certification } : {}),
        external_ids: { imdb_id: c.ids.imdb ?? undefined, tvdb_id: c.ids.tvdb ?? undefined },
        muse: { museId: hit.museId, certification: c.certification ?? undefined },
      };
    }
  }
  if (!details || typeof details.id !== 'number') {
    const coolingDown = metadataCooldownRemainingMs(db) > 0;
    if (coolingDown) {
      const cacheKey = `tmdb:${path}?${new URLSearchParams(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)))}`;
      const { rows: [hit] } = await db.query<{ body: Record<string, unknown> & { id?: number } }>(
        `select body from api_cache where key = $1 limit 1`,
        [cacheKey],
      ).catch(() => ({ rows: [] as { body: Record<string, unknown> & { id?: number } }[] }));
      if (hit?.body && typeof hit.body.id === 'number') {
        details = hit.body as Record<string, unknown> & { id: number };
      } else {
        return out(503, { error: 'Metadata service is temporarily cooling down. Please try again in a moment.' });
      }
    } else if (tmdb) {
      details = await cachedJson<Record<string, unknown> & { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string }>(
        db,
        path,
        query,
        () => tmdb.get(path, query),
        'tmdb',
      );
    } else {
      return out(503, { error: 'TMDB key not configured: set TMDB_API_KEY in .env' });
    }
  }
  if (u && overCap(certification(details), u.ratingCap)) return out(403, { error: `This is rated ${certification(details)}, above your limit of ${capLabel(u.ratingCap!)}` });
  const d = details as { id: number; title?: string; name?: string; release_date?: string; first_air_date?: string; original_language?: string; genres?: { name: string }[]; external_ids?: { imdb_id?: string; tvdb_id?: number } };
  const rule = await matchRequestRule(db, {
    mediaType: type,
    is4k: body.is4k,
    genres: (d.genres ?? []).map((g) => g.name),
    language: d.original_language ?? null,
    userId: u?.id ?? null,
  });
  const baseAuto = !u || can(u, 'auto_approve') || can(u, `auto_approve_${type === 'movie' ? 'movie' : 'tv'}`);
  const auto = rule?.autoApprove !== null && rule?.autoApprove !== undefined ? (can(u, 'admin') || rule.autoApprove) : baseAuto;
  const date = d.release_date || d.first_air_date;
  const ns = type === 'movie' ? 'movie' : 'series';
  const aliases = [
    { provider: 'tmdb', namespace: type, value: String(d.id) },
    ...(resolvedMuseId ? [{ provider: 'muse', namespace: ns, value: resolvedMuseId }] : []),
    ...(d.external_ids?.imdb_id ? [{ provider: 'imdb', namespace: ns, value: d.external_ids.imdb_id }] : []),
    ...(d.external_ids?.tvdb_id ? [{ provider: 'tvdb', namespace: ns, value: String(d.external_ids.tvdb_id) }] : []),
  ];
  const { id: workId } = await upsertWork(db, { kind: ns, title: d.title ?? d.name ?? 'Untitled', year: date ? Number(date.slice(0, 4)) : null, aliases, inLibrary: false });
  await saveTmdbRecord(db, type, details as Parameters<typeof saveTmdbRecord>[2]);
  const dupe = await db.query(`select id from request where work_id = $1 and status in ('pending', 'approved') and is_4k = $2`, [workId, Boolean(body.is4k)]);
  if (dupe.rowCount) return out(409, { error: 'Someone already asked for this' });
  if (u) {
    const q = await quotaLeft(db, u, type);
    if (q && q.left === 0) return out(429, { error: `You’ve used your ${q.limit} ${type === 'movie' ? 'movie' : 'TV'} requests for the last ${q.days} days` });
  }
  const episodes = type === 'tv' ? normalizeEpisodes(body.episodes) : {};
  const seasons = body.seasons?.length
    ? [...new Set(body.seasons)]
    : Object.keys(episodes).map(Number).sort((a, b) => a - b);
  const needsInitialVote = !auto && Boolean(u?.id);
  const { rows: [r] } = await db.query<{ id: string }>(
    `with ins as (
       insert into request (work_id, user_id, status, seasons, episodes, is_4k, note, decided_at)
       values ($1, $2, $3, $4, $5, $6, $7, case when $3 = 'approved' then now() end)
       returning id
     ),
     vote as (
       insert into request_vote (request_id, user_id)
       select ins.id, $2 from ins
       where $8::boolean and $2::uuid is not null
       on conflict do nothing
     )
     select id from ins`,
    [workId, u?.id ?? null, auto ? 'approved' : 'pending', seasons, JSON.stringify(episodes), Boolean(body.is4k), body.note ?? null, needsInitialVote],
  );
  const { autoApproveVotes } = needsInitialVote ? await getRequestSettings(db) : { autoApproveVotes: 0 };
  const autoByVotes = needsInitialVote && autoApproveVotes > 0 && 1 >= autoApproveVotes;
  let approved = auto;
  if (auto) {
    try {
      await approveWork(db, tmdb, workId, type, tmdbId, seasons, episodes, rule);
    } catch (err) {
      // Don't leave an approved request behind when adding the title failed: every retry would be refused as a duplicate.
      await db.query(`delete from request where id = $1`, [r!.id]).catch(() => undefined);
      throw err;
    }
  } else if (autoByVotes) {
    await approveWork(db, tmdb, workId, type, tmdbId, seasons, episodes, rule);
    const upd = await db.query(
      `update request set status = 'approved', decided_at = now() where id = $1 and status = 'pending' returning id`,
      [r!.id],
    );
    approved = Boolean(upd.rowCount);
  }
  await logActivity(db, { kind: 'request', workId, message: `${u?.username ?? 'Someone'} asked for ${d.title ?? d.name}${approved ? ' (approved automatically)' : ''}` });
  await sendNotification(db, { type: approved ? 'request.approved' : 'request.created', workId, userId: u?.id }, f);
  void dispatchAutomationHooks(db, { event: 'request', workId, title: d.title ?? d.name ?? 'Untitled', message: `${u?.username ?? 'Someone'} requested ${d.title ?? d.name}` }, { fetch: f }).catch(() => undefined);
  return out(201, (await db.query(`${REQ_SELECT} where r.id = $1`, [r!.id])).rows[0]);
}

async function applyRuleRouting(d: pg.Pool, workId: string, rule?: RequestRule) {
  if (!rule) return;
  if (rule.targetId) await d.query(`update work set target_id = $2 where id = $1`, [workId, rule.targetId]);
  if (rule.rootFolderId) await d.query(`update work set root_folder_id = $2 where id = $1`, [workId, rule.rootFolderId]);
}

async function approveWork(
  d: pg.Pool,
  tmdb: Tmdb | undefined,
  workId: string,
  type: TmdbType,
  tmdbId: number,
  seasons?: number[],
  episodes?: Record<string, number[]>,
  rule?: RequestRule,
) {
  await addToLibrary(d, tmdb!, type, tmdbId);
  await applyRuleRouting(d, workId, rule);
  const epMap = normalizeEpisodes(episodes);
  const epSeasons = Object.keys(epMap);
  if (type === 'tv' && epSeasons.length) {
    // Ensure episode rows exist, then monitor ONLY the requested episodes (plus any full seasons without episode overrides).
    const existing = await d.query<{ n: number }>(`select count(*)::int as n from unit where work_id = $1 and kind = 'episode'`, [workId]);
    if (!existing.rows[0]?.n && tmdb) await syncEpisodes(d, tmdb, workId);
    await d.query(`update unit set monitored = false where work_id = $1 and kind = 'episode'`, [workId]);
    const wholeSeasons = (seasons ?? []).filter((s) => !epMap[String(s)]);
    if (wholeSeasons.length) {
      await d.query(`update unit set monitored = true where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = any ($2::int[])`, [workId, wholeSeasons]);
    }
    for (const [sStr, eps] of Object.entries(epMap)) {
      await d.query(
        `update unit set monitored = true where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and (numbering->'aired'->>'episode')::int = any ($3::int[])`,
        [workId, Number(sStr), eps],
      );
    }
    await d.query(`update work set metadata = metadata || jsonb_build_object('requestedEpisodes', $2::jsonb) where id = $1`, [workId, JSON.stringify(epMap)]);
    await enqueue(d, 'search-work', { workId }, { dedupeKey: `search-work:${workId}` });
  } else if (type === 'tv' && seasons?.length) {
    await d.query(`update work set metadata = metadata || jsonb_build_object('importedMonitoring', $2::jsonb) where id = $1`, [workId, Object.fromEntries(seasons.map((s) => [s, true]))]);
    await enqueue(d, 'search-work', { workId }, { dedupeKey: `search-work:${workId}` });
  } else {
    await enqueue(d, 'search-work', { workId }, { dedupeKey: `search-work:${workId}` });
  }
}

/** First-class music requests (artists, individual albums, or single songs via MusicBrainz). */
export async function createMusicRequest(db: pg.Pool, f: Fetch | undefined, u: User | undefined, body: MusicRequestBody): Promise<{ code: number; body: unknown }> {
  if (u && !can(u, 'request')) return out(403, { error: 'Your account can’t make requests' });
  const mb = musicBrainz(f);
  const kind = body.type;
  const ns = kind === 'artist' ? 'artist' : kind === 'track' ? 'recording' : 'release_group';
  let canonicalMbid = body.mbid.trim().toLowerCase();
  let title = body.title?.trim();
  let artistName = body.artistName?.trim() || null;
  let albumTitle = body.albumTitle?.trim() || null;
  let albumMbid = body.albumMbid?.trim().toLowerCase() || null;
  let year = body.year ?? null;
  if (!title) {
    if (kind === 'artist') {
      const a = await mb.artist(canonicalMbid);
      canonicalMbid = a.mbid.toLowerCase();
      title = a.name;
    } else if (kind === 'track') {
      const rec = await mb.recording(canonicalMbid, { inc: ['artist-credits', 'releases', 'release-groups'] });
      const primary = pickPrimaryRelease(rec.releases, albumMbid);
      canonicalMbid = rec.mbid.toLowerCase();
      title = rec.title;
      artistName ??= rec.artistCredit;
      albumTitle ??= primary?.title ?? null;
      albumMbid ??= primary?.releaseGroupMbid?.toLowerCase() ?? null;
      const dt = rec.firstReleaseDate ?? primary?.date ?? null;
      year ??= dt ? Number(dt.slice(0, 4)) || null : null;
    } else {
      const rg = await mb.releaseGroup(canonicalMbid);
      canonicalMbid = rg.mbid.toLowerCase();
      title = rg.title;
      artistName = rg.artistCredit;
      year = rg.firstReleaseDate ? Number(rg.firstReleaseDate.slice(0, 4)) : null;
    }
  }
  const { id: workId } = await upsertWork(db, {
    kind,
    title: title || 'Untitled',
    year,
    aliases: [{ provider: 'musicbrainz', namespace: ns, value: canonicalMbid }],
    inLibrary: false,
  });
  const coverUrl = kind === 'album' ? COVER(canonicalMbid) : kind === 'track' && albumMbid ? COVER(albumMbid) : null;
  await db.query(
    `update work set metadata = metadata || $2::jsonb where id = $1`,
    [workId, { ...(artistName ? { artistName } : {}), ...(albumTitle ? { albumTitle } : {}), ...(albumMbid ? { albumMbid } : {}), ...(coverUrl ? { poster_path: coverUrl } : {}) }],
  );

  const rule = await matchRequestRule(db, { mediaType: 'music', userId: u?.id ?? null });
  const baseAuto = !u || can(u, 'auto_approve');
  const auto = rule?.autoApprove !== null && rule?.autoApprove !== undefined ? (can(u, 'admin') || rule.autoApprove) : baseAuto;

  const needsInitialVote = !auto && Boolean(u?.id);
  const reqClient = await db.connect();
  let r: { id: string } | undefined;
  try {
    await reqClient.query('begin');
    await reqClient.query(`select pg_advisory_xact_lock(hashtext('music-req:' || $1))`, [workId]);
    const dupe = await reqClient.query(`select id from request where work_id = $1 and status in ('pending', 'approved')`, [workId]);
    if (dupe.rowCount) {
      await reqClient.query('rollback');
      return out(409, { error: 'Someone already asked for this' });
    }
    r = (await reqClient.query<{ id: string }>(
      `with ins as (
         insert into request (work_id, user_id, status, note, decided_at)
         values ($1, $2, $3, $4, case when $3 = 'approved' then now() end)
         returning id
       ),
       vote as (
         insert into request_vote (request_id, user_id)
         select ins.id, $2 from ins
         where $5::boolean and $2::uuid is not null
         on conflict do nothing
       )
       select id from ins`,
      [workId, u?.id ?? null, auto ? 'approved' : 'pending', body.note ?? null, needsInitialVote],
    )).rows[0];
    await reqClient.query('commit');
  } catch (err) {
    await reqClient.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    reqClient.release();
  }
  const { autoApproveVotes } = needsInitialVote ? await getRequestSettings(db) : { autoApproveVotes: 0 };
  const autoByVotes = needsInitialVote && autoApproveVotes > 0 && 1 >= autoApproveVotes;
  let approved = auto;
  let finalWorkId = workId;
  if (auto || autoByVotes) {
    const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
    const rootId = rule?.rootFolderId ?? root?.id ?? null;
    let approvedId: string;
    try {
      approvedId = kind === 'artist'
        ? await addArtist(db, mb, canonicalMbid, 'all', rootId, f)
        : kind === 'track'
          ? await addTrack(db, mb, canonicalMbid, rootId, { title, artistName, albumTitle, albumMbid, year })
          : await addAlbum(db, mb, canonicalMbid, rootId);
    } catch (err) {
      // Do not leave behind an approved request when acquisition setup failed so retries can succeed.
      if (auto) await db.query(`delete from request where id = $1`, [r!.id]).catch(() => undefined);
      throw err;
    }
    if (autoByVotes) {
      const upd = await db.query(
        `update request set status = 'approved', decided_at = now(), work_id = $2 where id = $1 and status = 'pending' returning id`,
        [r!.id, approvedId],
      );
      approved = Boolean(upd.rowCount);
      if (approvedId !== workId) finalWorkId = approvedId;
    } else if (approvedId !== workId) {
      await db.query(`update request set work_id = $2 where id = $1`, [r!.id, approvedId]);
      finalWorkId = approvedId;
    }
    await applyRuleRouting(db, approvedId, rule);
  }
  await logActivity(db, { kind: 'request', workId: finalWorkId, message: `${u?.username ?? 'Someone'} asked for ${title}${artistName ? ` by ${artistName}` : ''}${approved ? ' (approved automatically)' : ''}` });
  await sendNotification(db, { type: approved ? 'request.approved' : 'request.created', workId: finalWorkId, userId: u?.id }, f);
  void dispatchAutomationHooks(db, { event: 'request', workId: finalWorkId, title: title || 'Untitled', message: `${u?.username ?? 'Someone'} requested ${title}${artistName ? ` by ${artistName}` : ''}` }, { fetch: f }).catch(() => undefined);
  return out(201, (await db.query(`${REQ_SELECT} where r.id = $1`, [r!.id])).rows[0]);
}

export function peopleRoutes(app: FastifyInstance, { db, tmdb, agg, fetch: f, musicFetch }: { db: pg.Pool; tmdb?: Tmdb; agg?: Aggregator; fetch?: Fetch; musicFetch?: Fetch }) {
  const mf = musicFetch ?? f;
  notifyHook.send = (d, e) => sendNotification(d, e, f);

  /** Whether what this user puts on their watchlist turns into requests; `plex`: their watchlist is synced with Plex. */
  app.get('/api/me/watchlist', async (req) => ({
    available: Boolean(req.user),
    plex: Boolean(req.user && (await userPlexToken(db, req.user.id))),
    enabled: Boolean(req.user && (await getSetting<boolean>(db, `watchlist:${req.user.id}`))),
  }));
  app.put<{ Body: { enabled: boolean } }>('/api/me/watchlist', {
    schema: { body: { type: 'object', required: ['enabled'], additionalProperties: false, properties: { enabled: { type: 'boolean' } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await setSetting(db, `watchlist:${req.user.id}`, req.body.enabled);
    if (req.body.enabled) await enqueue(db, 'sync-watchlists', {}, { dedupeKey: 'sync-watchlists' });
    return { enabled: req.body.enabled };
  });

  const requestSettings = () => getRequestSettings(db);

  const requestLocks = new Map<string, Promise<unknown>>();
  function withRequestLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = requestLocks.get(id) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const cleanup = next.finally(() => {
      if (requestLocks.get(id) === cleanup) requestLocks.delete(id);
    });
    requestLocks.set(id, cleanup);
    return next;
  }

  type DecideResult = { ok: true } | { ok: false; code: number; error: string };

  async function decidePendingRequestLocked(
    requestId: string,
    approve: boolean,
    decidedBy: string | null,
    note: string | null,
    activityMessage?: string,
  ): Promise<DecideResult> {
    const { rows: [r] } = await db.query<{
      work_id: string; user_id: string | null; seasons: number[]; episodes: Record<string, number[]>; is_4k: boolean;
      kind: string; tmdb: string | null; mbid: string | null; title: string;
      metadata: { artistName?: string; albumTitle?: string; albumMbid?: string } | null; year: number | null;
      payload: { genres?: { name: string }[]; original_language?: string } | null;
    }>(
      `select r.work_id, r.user_id, r.seasons, r.episodes, r.is_4k, w.kind, w.title, w.year, w.metadata,
         xt.value as tmdb, xm.value as mbid, s.payload
       from request r join work w on w.id = r.work_id
       left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
       left join external_id xm on xm.work_id = w.id and xm.provider = 'musicbrainz' and xm.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
       where r.id = $1 and r.status = 'pending'`,
      [requestId],
    );
    if (!r) return { ok: false, code: 404, error: 'That request was already handled' };

    // Verify provider prerequisites & run acquisition setup BEFORE committing status='approved'
    // so missing config or transient upstream failures keep the request pending & recoverable.
    let finalWorkId = r.work_id;
    if (approve) {
      if (isMusicKind(r.kind)) {
        if (!r.mbid) return { ok: false, code: 400, error: 'Cannot approve music request without a MusicBrainz ID' };
        const rule = await matchRequestRule(db, { mediaType: 'music', userId: r.user_id });
        const { rows: [root] } = await db.query<{ id: string }>(`select id from root_folder where kind = 'music' order by created_at limit 1`);
        const rootId = rule?.rootFolderId ?? root?.id ?? null;
        const mb = musicBrainz(mf);
        const approvedId = r.kind === 'artist'
          ? await addArtist(db, mb, r.mbid, 'all', rootId, mf)
          : r.kind === 'track'
            ? await addTrack(db, mb, r.mbid, rootId, {
              title: r.title,
              artistName: r.metadata?.artistName ?? null,
              albumTitle: r.metadata?.albumTitle ?? null,
              albumMbid: r.metadata?.albumMbid ?? null,
              year: r.year,
            })
            : await addAlbum(db, mb, r.mbid, rootId);
        finalWorkId = approvedId;
        await applyRuleRouting(db, approvedId, rule);
      } else {
        if (!tmdb) return { ok: false, code: 503, error: 'TMDB key not configured: set TMDB_API_KEY before approving movie or TV requests' };
        if (!r.tmdb) return { ok: false, code: 400, error: 'Cannot approve request without a TMDB ID' };
        const mediaType = r.kind === 'movie' ? 'movie' : 'tv';
        const rule = await matchRequestRule(db, {
          mediaType,
          is4k: r.is_4k,
          genres: (r.payload?.genres ?? []).map((g) => g.name),
          language: r.payload?.original_language ?? null,
          userId: r.user_id,
        });
        await approveWork(db, tmdb, r.work_id, mediaType, Number(r.tmdb), r.seasons, r.episodes, rule);
      }
    }

    const updated = await db.query(
      `update request set status = $2, decided_by = $3, decided_at = now(), note = coalesce($4, note), work_id = $5
       where id = $1 and status = 'pending' returning id`,
      [requestId, approve ? 'approved' : 'declined', decidedBy, note, finalWorkId],
    );
    if (!updated.rowCount) return { ok: false, code: 404, error: 'That request was already handled' };

    await logActivity(db, { kind: 'request', workId: finalWorkId, message: activityMessage ?? `${approve ? 'Approved' : 'Declined'} the request for ${r.title}` });
    await sendNotification(db, { type: approve ? 'request.approved' : 'request.declined', workId: finalWorkId, userId: r.user_id ?? undefined, message: note ?? undefined }, f);
    return { ok: true };
  }

  function decidePendingRequest(
    requestId: string,
    approve: boolean,
    decidedBy: string | null,
    note: string | null,
    activityMessage?: string,
  ): Promise<DecideResult> {
    return withRequestLock(requestId, () => decidePendingRequestLocked(requestId, approve, decidedBy, note, activityMessage));
  }

  app.get('/api/settings/requests', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage request settings' });
    return requestSettings();
  });

  app.put<{ Body: { autoApproveVotes: number } }>('/api/settings/requests', {
    schema: { body: { type: 'object', required: ['autoApproveVotes'], additionalProperties: false, properties: { autoApproveVotes: { type: 'integer', minimum: 0, maximum: 50 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage request settings' });
    const next = { autoApproveVotes: req.body.autoApproveVotes };
    await setSetting(db, 'requests.settings', next);
    return next;
  });

  app.get<{ Querystring: { status?: string; mine?: string; limit?: string; offset?: string } }>('/api/requests', async (req, reply) => {
    const isManager = can(req.user, 'manage_requests');
    const mineOnly = req.query.mine === 'true';
    const userId = req.user?.id ?? null;
    const cap = req.user?.ratingCap ?? null;
    const allowed = allowedRatings(cap);

    let limit = 200;
    if (req.query.limit !== undefined && req.query.limit !== '') {
      const s = typeof req.query.limit === 'string' ? req.query.limit.trim() : '';
      if (!/^\d+$/.test(s) || Number(s) < 1) return reply.code(400).send({ error: 'limit must be a positive integer' });
      limit = Math.min(200, Number(s));
    }
    let offset = 0;
    if (req.query.offset !== undefined && req.query.offset !== '') {
      const s = typeof req.query.offset === 'string' ? req.query.offset.trim() : '';
      if (!/^\d+$/.test(s) || Number(s) > 100_000) return reply.code(400).send({ error: 'offset must be a non-negative integer' });
      offset = Number(s);
    }

    if (mineOnly && !userId) return [];

    const params: unknown[] = [req.query.status ?? null];
    const clauses: string[] = [`($1::text is null or r.status = $1)`];
    if (mineOnly && userId) {
      params.push(userId);
      clauses.push(`r.user_id = $${params.length}`);
    } else if (!isManager && userId) {
      params.push(userId);
      clauses.push(`(r.user_id = $${params.length} or r.status = 'pending')`);
    }
    if (allowed) {
      params.push(allowed);
      clauses.push(`(w.kind in ('artist', 'album', 'track') or tmdb_certification(s.payload) = any ($${params.length}::text[]))`);
    }
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;
    const { rows: mainRows } = await db.query(
      `${REQ_SELECT} where ${clauses.join(' and ')} order by r.status = 'pending' desc, r.created_at desc limit $${limitIdx} offset $${offsetIdx}`,
      [...params, limit, offset],
    );

    let rows = mainRows;
    // Ensure a member's own request history (e.g. ready-to-watch items with play links) is never crowded out
    // when the household pending queue hits the default 200-row limit on the All view.
    if (!isManager && userId && !mineOnly && !req.query.status && req.query.limit === undefined && req.query.offset === undefined && mainRows.length >= limit) {
      const ownParams: unknown[] = [userId];
      const ownClauses: string[] = [`r.user_id = $1`];
      if (allowed) {
        ownParams.push(allowed);
        ownClauses.push(`(w.kind in ('artist', 'album', 'track') or tmdb_certification(s.payload) = any ($${ownParams.length}::text[]))`);
      }
      const { rows: ownRows } = await db.query(
        `${REQ_SELECT} where ${ownClauses.join(' and ')} order by r.status = 'pending' desc, r.created_at desc limit 200`,
        ownParams,
      );
      const seen = new Set(mainRows.map((r) => r.id as string));
      const extras = ownRows.filter((r) => !seen.has(r.id as string));
      if (extras.length) {
        rows = [...mainRows, ...extras].sort((a, b) => {
          const ap = a.status === 'pending' ? 1 : 0;
          const bp = b.status === 'pending' ? 1 : 0;
          if (ap !== bp) return bp - ap;
          return Date.parse(String(b.createdAt)) - Date.parse(String(a.createdAt));
        });
      }
    }

    const reqIds = rows.map((r) => r.id as string);
    const votesByReq = new Map<string, { voters: string[]; votedByMe: boolean }>();
    if (reqIds.length) {
      const { rows: votes } = await db.query<{ request_id: string; user_id: string; username: string }>(
        `select rv.request_id, rv.user_id, u.username from request_vote rv join app_user u on u.id = rv.user_id where rv.request_id = any ($1::uuid[]) order by rv.created_at asc`,
        [reqIds],
      );
      for (const v of votes) {
        let entry = votesByReq.get(v.request_id);
        if (!entry) { entry = { voters: [], votedByMe: false }; votesByReq.set(v.request_id, entry); }
        entry.voters.push(v.username);
        if (userId && v.user_id === userId) entry.votedByMe = true;
      }
    }

    const { autoApproveVotes } = await requestSettings();
    const availIds = [...new Set(rows.filter((r) => r.status === 'available').map((r) => r.workId as string))];
    const byWork = new Map<string, { url: string; server: string; kind: string }>();
    if (availIds.length) {
      const { rows: links } = await db.query<{ work_id: string; kind: 'plex' | 'jellyfin' | 'emby'; name: string; settings: { url: string; machineId?: string }; key: string }>(
        `select e.work_id, m.kind, m.name, m.settings, e.value as key from external_id e join media_server m on m.id::text = e.namespace
         where e.work_id = any ($1::uuid[]) and e.provider = m.kind order by m.name`,
        [availIds],
      );
      for (const l of links) {
        if (byWork.has(l.work_id)) continue;
        const url = playUrlFor(l, l.key);
        if (url) byWork.set(l.work_id, { url, server: l.name, kind: l.kind });
      }
    }
    return rows.map((r) => {
      const link = byWork.get(r.workId as string);
      const v = votesByReq.get(r.id as string);
      return {
        ...r,
        voteCount: v?.voters.length ?? 0,
        votedByMe: v?.votedByMe ?? false,
        voters: v?.voters ?? [],
        autoApproveVotes,
        ...(link ? { playUrl: link.url, playServer: link.server, playKind: link.kind } : {}),
      };
    });
  });

  /** Household member: toggle a "+1" upvote on a pending request. Auto-approves once the vote threshold is reached. */
  app.post<{ Params: { id: string } }>('/api/requests/:id/vote', { schema: { params: uuidParam } }, async (req, reply) => {
    const user = req.user;
    if (!user) return reply.code(401).send({ error: 'Sign in to vote on requests' });

    const res = await withRequestLock(req.params.id, async () => {
      const client = await db.connect();
      let requestTitle = '';
      let voted = false;
      let voters: string[] = [];
      let voteCount = 0;
      try {
        await client.query('begin');
        const { rows: [r] } = await client.query<{ id: string; status: string; kind: string; title: string; cert: string | null }>(
          `select r.id, r.status, w.kind, w.title, tmdb_certification(s.payload) as cert
           from request r join work w on w.id = r.work_id
           left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
           left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
           where r.id = $1
           for update of r`,
          [req.params.id],
        );
        if (!r) {
          await client.query('rollback');
          return { code: 404, body: { error: 'Request not found' } };
        }
        if (r.status !== 'pending') {
          await client.query('rollback');
          return { code: 409, body: { error: 'That request is no longer pending' } };
        }
        if (user.ratingCap && !isMusicKind(r.kind) && !withinCap(r.cert ?? undefined, user.ratingCap)) {
          await client.query('rollback');
          return { code: 403, body: { error: `This title is outside your age rating limit (${capLabel(user.ratingCap)})` } };
        }
        requestTitle = r.title;

        const existing = await client.query(`select 1 from request_vote where request_id = $1 and user_id = $2`, [r.id, user.id]);
        if (existing.rowCount) {
          await client.query(`delete from request_vote where request_id = $1 and user_id = $2`, [r.id, user.id]);
          voted = false;
        } else {
          await client.query(`insert into request_vote (request_id, user_id) values ($1, $2)`, [r.id, user.id]);
          voted = true;
        }

        const { rows: votes } = await client.query<{ username: string }>(
          `select u.username from request_vote rv join app_user u on u.id = rv.user_id where rv.request_id = $1 order by rv.created_at asc`,
          [r.id],
        );
        voters = votes.map((v) => v.username);
        voteCount = voters.length;
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      const { autoApproveVotes } = await requestSettings();
      let autoApproved = false;
      if (voted && autoApproveVotes > 0 && voteCount >= autoApproveVotes) {
        const decision = await decidePendingRequestLocked(
          req.params.id,
          true,
          null,
          null,
          `Auto-approved ${requestTitle} after reaching ${voteCount} household votes`,
        );
        if (!decision.ok) {
          if (decision.code !== 404) {
            return {
              code: decision.code,
              body: { error: decision.error, voted, voteCount, voters, autoApproved: false, autoApproveVotes },
            };
          }
        } else {
          autoApproved = true;
        }
      }
      return { code: 200, body: { voted, voteCount, voters, autoApproved, autoApproveVotes } };
    });

    return reply.code(res.code).send(res.body);
  });

  app.post<{ Body: RequestBody }>('/api/requests', {
    schema: {
      body: {
        type: 'object',
        required: ['type', 'tmdbId'],
        additionalProperties: false,
        properties: {
          type: { enum: ['movie', 'tv'] },
          tmdbId: { type: 'integer', minimum: 1 },
          seasons: { type: 'array', items: { type: 'integer', minimum: 0 } },
          episodes: { type: 'object', additionalProperties: { type: 'array', items: { type: 'integer', minimum: 1 } } },
          is4k: { type: 'boolean' },
          note: { type: 'string', maxLength: 500 },
        },
      },
    },
  }, async (req, reply) => {
    const r = await createRequest(db, tmdb, f, req.user, req.body, { agg });
    return reply.code(r.code).send(r.body);
  });

  app.post<{ Body: MusicRequestBody }>('/api/requests/music', {
    schema: {
      body: {
        type: 'object',
        required: ['type', 'mbid'],
        additionalProperties: false,
        properties: {
          type: { enum: ['artist', 'album', 'track'] },
          mbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
          title: { type: 'string', maxLength: 300 },
          artistName: { type: 'string', maxLength: 300 },
          albumTitle: { type: 'string', maxLength: 300 },
          albumMbid: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
          year: { type: ['integer', 'null'] },
          note: { type: 'string', maxLength: 500 },
        },
      },
    },
  }, async (req, reply) => {
    const r = await createMusicRequest(db, mf, req.user, req.body);
    return reply.code(r.code).send(r.body);
  });

  app.post<{ Params: { id: string; action: 'approve' | 'decline' }; Body: { note?: string } }>('/api/requests/:id/:action', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, action: { enum: ['approve', 'decline'] } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'manage_requests')) return reply.code(403).send({ error: 'Only request managers can do this' });
    const decision = await decidePendingRequest(req.params.id, req.params.action === 'approve', req.user?.id ?? null, req.body?.note ?? null);
    if (!decision.ok) return reply.code(decision.code).send({ error: decision.error });
    return { ok: true };
  });

  // ---------- Request Override Rules ----------
  const RULE_SELECT = `
    select rr.id, rr.name, rr.priority, rr.enabled, rr.media_type as "mediaType", rr.is_4k as "is4k",
           rr.genres, rr.languages, rr.user_ids as "userIds",
           rr.target_id as "targetId", qt.name as "targetName",
           rr.root_folder_id as "rootFolderId", rf.path as "rootFolderPath",
           rr.auto_approve as "autoApprove", rr.created_at as "createdAt"
    from request_rule rr
    left join quality_target qt on qt.id = rr.target_id
    left join root_folder rf on rf.id = rr.root_folder_id`;

  app.get('/api/request-rules', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view request rules' });
    return (await db.query(`${RULE_SELECT} order by rr.priority asc, rr.created_at asc`)).rows;
  });

  const ruleBodySchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      priority: { type: 'integer', minimum: 0, maximum: 10_000 },
      enabled: { type: 'boolean' },
      mediaType: { type: ['string', 'null'], enum: ['movie', 'tv', 'music', null] },
      is4k: { type: ['boolean', 'null'] },
      genres: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 60 } },
      languages: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 10 } },
      userIds: { type: 'array', maxItems: 100, items: { type: 'string', format: 'uuid' } },
      targetId: { type: ['string', 'null'], format: 'uuid' },
      rootFolderId: { type: ['string', 'null'], format: 'uuid' },
      autoApprove: { type: ['boolean', 'null'] },
    },
  };

  app.post<{ Body: Partial<RequestRule> & { name: string } }>('/api/request-rules', {
    schema: { body: { ...ruleBodySchema, required: ['name'] } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage request rules' });
    const b = req.body;
    const { rows: [created] } = await db.query<{ id: string }>(
      `insert into request_rule (name, priority, enabled, media_type, is_4k, genres, languages, user_ids, target_id, root_folder_id, auto_approve)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [
        b.name.trim(),
        b.priority ?? 100,
        b.enabled ?? true,
        b.mediaType ?? null,
        b.is4k ?? null,
        (b.genres ?? []).map((g) => g.trim()).filter(Boolean),
        (b.languages ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean),
        b.userIds ?? [],
        b.targetId ?? null,
        b.rootFolderId ?? null,
        b.autoApprove ?? null,
      ],
    );
    return reply.code(201).send((await db.query(`${RULE_SELECT} where rr.id = $1`, [created!.id])).rows[0]);
  });

  app.put<{ Params: { id: string }; Body: Partial<RequestRule> }>('/api/request-rules/:id', {
    schema: { params: uuidParam, body: ruleBodySchema },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage request rules' });
    const { rows: [cur] } = await db.query<RequestRule>(`${RULE_SELECT} where rr.id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Rule not found' });
    const b = req.body;
    await db.query(
      `update request_rule set name = $2, priority = $3, enabled = $4, media_type = $5, is_4k = $6, genres = $7, languages = $8,
         user_ids = $9, target_id = $10, root_folder_id = $11, auto_approve = $12 where id = $1`,
      [
        req.params.id,
        b.name !== undefined ? b.name.trim() : cur.name,
        b.priority ?? cur.priority,
        b.enabled ?? cur.enabled,
        b.mediaType !== undefined ? b.mediaType : cur.mediaType,
        b.is4k !== undefined ? b.is4k : cur.is4k,
        b.genres !== undefined ? b.genres.map((g) => g.trim()).filter(Boolean) : cur.genres,
        b.languages !== undefined ? b.languages.map((l) => l.trim().toLowerCase()).filter(Boolean) : cur.languages,
        b.userIds !== undefined ? b.userIds : cur.userIds,
        b.targetId !== undefined ? b.targetId : cur.targetId,
        b.rootFolderId !== undefined ? b.rootFolderId : cur.rootFolderId,
        b.autoApprove !== undefined ? b.autoApprove : cur.autoApprove,
      ],
    );
    return (await db.query(`${RULE_SELECT} where rr.id = $1`, [req.params.id])).rows[0];
  });

  app.delete<{ Params: { id: string } }>('/api/request-rules/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage request rules' });
    const r = await db.query(`delete from request_rule where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Rule not found' });
  });

  app.delete<{ Params: { id: string } }>('/api/requests/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from request where id = $1 and ($2::uuid is null or user_id = $2 and status = 'pending')`, [req.params.id, can(req.user, 'manage_requests') ? null : req.user!.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Request not found' });
  });

  app.get('/api/me/quota', async (req) => {
    const { autoApproveVotes } = await requestSettings();
    return req.user
      ? { movie: await quotaLeft(db, req.user, 'movie'), tv: await quotaLeft(db, req.user, 'tv'), autoApproveVotes }
      : { autoApproveVotes };
  });

  // ---------- Issues ----------
  app.get<{ Querystring: { status?: string } }>('/api/issues', async (req) => (await db.query(
    // Where the file is on disk and what it was released as are for whoever handles problems; a report on a title the
    // caller may no longer see (a limit set since) is left out.
    `select i.id, i.kind, i.message, i.status, i.created_at as "createdAt", i.resolved_at as "resolvedAt", w.id as "workId", w.title, u.username,
            case when $3 then f.path end as "filePath", case when $3 then f.release_title end as "releaseTitle", (select count(*) from issue_comment c where c.issue_id = i.id)::int as comments
     from issue i join work w on w.id = i.work_id left join app_user u on u.id = i.user_id left join file f on f.id = i.file_id
     where ($1::text is null or i.status = $1) and ($2::uuid is null or i.user_id = $2) and ${withinScope('$4')} order by i.status = 'open' desc, i.created_at desc limit 200`,
    [req.query.status ?? null, can(req.user, 'manage_issues') ? null : req.user?.id ?? null, can(req.user, 'manage_issues'), scopeFor(req.user)],
  )).rows);

  app.post<{ Body: { workId: string; unitId?: string; kind: 'video' | 'audio' | 'subtitles' | 'wrong' | 'other'; message: string } }>('/api/issues', {
    schema: { body: { type: 'object', required: ['workId', 'kind', 'message'], additionalProperties: false, properties: { workId: { type: 'string', format: 'uuid' }, unitId: { type: 'string', format: 'uuid' }, kind: { enum: ['video', 'audio', 'subtitles', 'wrong', 'other'] }, message: { type: 'string', minLength: 1, maxLength: 2000 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'create_issues')) return reply.code(403).send({ error: 'Your account can’t report problems' });
    // A title they may not see answers as one that does not exist: the report would otherwise hand back its name and file.
    if (!(await canAccessWork(db, req.user, req.body.workId))) return reply.code(404).send({ error: 'Title not found' });
    // Linked to the file (and through it the release) that caused it.
    const { rows: [file] } = await db.query<{ id: string }>(`select id from file where work_id = $1 and extra is null and ($2::uuid is null or $2 = any (unit_ids)) order by imported_at desc limit 1`, [req.body.workId, req.body.unitId ?? null]);
    const { rows: [i] } = await db.query(`insert into issue (work_id, unit_id, file_id, user_id, kind, message) values ($1, $2, $3, $4, $5, $6) returning id`,
      [req.body.workId, req.body.unitId ?? null, file?.id ?? null, req.user?.id ?? null, req.body.kind, req.body.message]);
    await sendNotification(db, { type: 'issue.created', workId: req.body.workId, userId: req.user?.id, message: req.body.message }, f);
    return reply.code(201).send(i);
  });

  app.get<{ Params: { id: string } }>('/api/issues/:id/comments', { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [issue] } = await db.query<{ user_id: string | null }>(`select user_id from issue where id = $1`, [req.params.id]);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    if (!can(req.user, 'manage_issues') && issue.user_id !== req.user?.id) {
      return reply.code(403).send({ error: 'You can only view comments on your own issues' });
    }
    return (await db.query(
      `select c.id, c.message, c.created_at as "createdAt", u.username from issue_comment c left join app_user u on u.id = c.user_id where c.issue_id = $1 order by c.id`, [req.params.id],
    )).rows;
  });
  app.post<{ Params: { id: string }; Body: { message: string } }>('/api/issues/:id/comments', { schema: { params: uuidParam, body: { type: 'object', required: ['message'], properties: { message: { type: 'string', minLength: 1 } } } } }, async (req, reply) => {
    const { rows: [issue] } = await db.query<{ user_id: string | null }>(`select user_id from issue where id = $1`, [req.params.id]);
    if (!issue) return reply.code(404).send({ error: 'Issue not found' });
    if (!can(req.user, 'manage_issues') && issue.user_id !== req.user?.id) {
      return reply.code(403).send({ error: 'You can only comment on your own issues' });
    }
    await db.query(`insert into issue_comment (issue_id, user_id, message) values ($1, $2, $3)`, [req.params.id, req.user?.id ?? null, req.body.message]);
    return reply.code(201).send({ ok: true });
  });

  app.post<{ Params: { id: string } }>('/api/issues/:id/resolve', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'manage_issues')) return reply.code(403).send({ error: 'Only issue managers can do this' });
    const { rows: [i] } = await db.query<{ work_id: string; user_id: string | null }>(`update issue set status = 'resolved', resolved_at = now() where id = $1 returning work_id, user_id`, [req.params.id]);
    if (!i) return reply.code(404).send({ error: 'Issue not found' });
    await sendNotification(db, { type: 'issue.resolved', workId: i.work_id, userId: i.user_id ?? undefined }, f);
    return { ok: true };
  });

  /** "Replace this file": blocklists the release that caused the issue, moves the file to .recycle and searches again. */
  app.post<{ Params: { id: string } }>('/api/issues/:id/replace', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'manage_issues')) return reply.code(403).send({ error: 'Only issue managers can do this' });
    const { rows: [i] } = await db.query<{ work_id: string; file_id: string | null; path: string | null; release_title: string | null; root: string | null }>(
      `select i.work_id, i.file_id, f.path, f.release_title, r.path as root from issue i left join file f on f.id = i.file_id left join work w on w.id = i.work_id left join root_folder r on r.id = w.root_folder_id where i.id = $1`, [req.params.id]);
    if (!i?.path) return reply.code(400).send({ error: 'There’s no file linked to this issue' });
    if (i.release_title) {
      await addToBlocklist(db, {
        workId: i.work_id,
        title: i.release_title,
        qualityLabel: qualityLabel(parse(i.release_title)),
        reasonCode: 'issue-report',
        reason: 'Replaced after an issue report',
      });
    }
    const bin = await recycle(db, i.path, i.root);
    await db.query(`delete from file where id = $1`, [i.file_id]);
    await logActivity(db, { kind: 'replaced', workId: i.work_id, message: `Moved ${basename(i.path)} to the recycle folder and searching for a replacement`, undo: { action: 'restore-file', from: bin, to: i.path } });
    await enqueue(db, 'search-work', { workId: i.work_id }, { dedupeKey: `search-work:${i.work_id}` });
    await db.query(`update issue set status = 'resolved', resolved_at = now() where id = $1`, [req.params.id]);
    return { ok: true };
  });

  // ---------- Notification channels ----------
  app.get('/api/notifications', async (req) => (await db.query<ChannelRow>(
    `select id, name, kind, config, event_types, user_id, enabled from notification_channel where ($1::uuid is null or user_id = $1) order by name`, [can(req.user, 'admin') ? null : req.user?.id ?? null],
  )).rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, config: redact(r.config as Record<string, unknown>), eventTypes: r.event_types, userId: r.user_id, enabled: r.enabled })));

  app.get('/api/notifications/events', async () => EVENT_TYPES.filter((t) => t !== 'test').map((type) => ({ type, template: defaultTemplates[type], sample: preview(defaultTemplates[type], type) })));

  app.post<{ Body: { name: string; config: ChannelConfig; eventTypes: string[]; personal?: boolean } }>('/api/notifications', {
    schema: { body: { type: 'object', required: ['name', 'config', 'eventTypes'], properties: { name: { type: 'string', minLength: 1 }, config: { type: 'object', required: ['type'] }, eventTypes: { type: 'array', items: { type: 'string' } }, personal: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const t = await testChannel(req.body.config, { fetch: f });
    if (!t.ok) return reply.code(400).send({ error: t.error });
    const { rows: [r] } = await db.query(`insert into notification_channel (name, kind, config, event_types, user_id) values ($1, $2, $3, $4, $5) returning id`,
      [req.body.name, req.body.config.type, sealFields(req.body.config), req.body.eventTypes, req.body.personal ? req.user?.id ?? null : null]);
    return reply.code(201).send(r);
  });
  app.delete<{ Params: { id: string } }>('/api/notifications/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from notification_channel where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
  });
  app.post<{ Body: { config: ChannelConfig } }>('/api/notifications/test', async (req) => testChannel(req.body.config, { fetch: f }));
  app.post<{ Body: { type: EventType; template: Template } }>('/api/notifications/preview', async (req) => preview(req.body.template, sampleEvent(req.body.type)));
  app.get('/api/notifications/templates', async () => ({ ...defaultTemplates, ...(await getSetting<Record<string, Template>>(db, 'notify.templates')) }));
  app.put<{ Body: Record<string, Template> }>('/api/notifications/templates', async (req) => {
    await setSetting(db, 'notify.templates', req.body);
    return { ok: true };
  });

  // Browser push: each signed-in device subscribes itself. Global VAPID private key is injected server-side at dispatch time.
  app.get('/api/push/key', async () => ({ publicKey: (await vapid(db)).publicKey }));
  app.post<{ Body: { subscription: { endpoint: string; keys: { p256dh: string; auth: string } } } }>('/api/push/subscribe', {
    schema: {
      body: {
        type: 'object',
        required: ['subscription'],
        additionalProperties: false,
        properties: {
          subscription: {
            type: 'object',
            required: ['endpoint', 'keys'],
            additionalProperties: false,
            properties: {
              endpoint: { type: 'string', minLength: 10, maxLength: 2000 },
              keys: {
                type: 'object',
                required: ['p256dh', 'auth'],
                additionalProperties: false,
                properties: {
                  p256dh: { type: 'string', minLength: 16, maxLength: 300, pattern: '^[A-Za-z0-9_+/=-]+$' },
                  auth: { type: 'string', minLength: 8, maxLength: 100 },
                },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    let endpoint: string;
    try {
      endpoint = await assertSafePushEndpoint(req.body.subscription.endpoint);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const uid = req.user?.id ?? null;
    const subscription = { endpoint, keys: req.body.subscription.keys };
    const events = ['request.approved', 'request.declined', 'request.available', 'issue.resolved', ...(can(req.user, 'admin') ? ['failed', 'health', 'request.created', 'issue.created'] : [])];
    const config = sealFields({ type: 'webpush', subscription });
    const existing = await db.query<{ id: string }>(
      `select id from notification_channel where kind = 'webpush' and user_id is not distinct from $1 and config->'subscription'->>'endpoint' = $2 limit 1`,
      [uid, endpoint],
    );
    if (existing.rows[0]) {
      await db.query(`update notification_channel set config = $2, event_types = $3, enabled = true where id = $1`, [existing.rows[0].id, config, events]);
      return reply.code(200).send({ ok: true });
    }
    const { rows: [cnt] } = await db.query<{ n: number }>(
      `select count(*)::int as n from notification_channel where kind = 'webpush' and user_id is not distinct from $1`,
      [uid],
    );
    if ((cnt?.n ?? 0) >= 20) {
      return reply.code(429).send({ error: 'Too many browser push subscriptions for this account' });
    }
    await db.query(`insert into notification_channel (name, kind, config, event_types, user_id) values ($1, 'webpush', $2, $3, $4)`,
      ['This browser', config, events, uid]);
    return reply.code(201).send({ ok: true });
  });

  // ---------- Retention & Leaving Soon Plex Collections ----------
  app.get('/api/settings/retention', async () => getRetentionConfig(db));
  app.put<{ Body: Partial<RetentionConfig> }>('/api/settings/retention', {
    schema: { body: { type: 'object', additionalProperties: false, properties: {
      keepDaysAfterWatched: { type: 'integer', minimum: 0, maximum: 3650 },
      graceDays: { type: 'integer', minimum: 0, maximum: 365 },
      collectionName: { type: 'string', minLength: 1, maxLength: 80 },
      pinToHome: { type: 'boolean' },
      rescueOnPlay: { type: 'boolean' },
      autoRecycle: { type: 'boolean' },
      excludeTags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 40 } },
    } } },
  }, async (req) => {
    const next = { ...(await getRetentionConfig(db)), ...req.body };
    await setSetting(db, 'retention', next);
    if (next.excludeTags?.length) {
      const removed = await db.query(
        `delete from retention_item ri using work w where ri.work_id = w.id and ri.status = 'queued' and w.tags && $1::text[]`,
        [next.excludeTags],
      );
      if (removed.rowCount) await syncLeavingSoonCollections(db, f).catch(() => undefined);
    }
    return next;
  });
  app.get('/api/retention/queue', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view the retention queue' });
    const cfg = await getRetentionConfig(db);
    const { rows } = await db.query<{
      workId: string; title: string; year: number | null; kind: string; status: 'queued' | 'kept'; queuedAt: string; expiresAt: string; reason: string;
      bytes: number; lastWatchedAt: string | null; posterPath: string | null;
    }>(
      `select ri.work_id as "workId", w.title, w.year, w.kind, ri.status, ri.queued_at as "queuedAt", ri.expires_at as "expiresAt", ri.reason,
         coalesce((select sum(size)::float8 from file where work_id = w.id), 0) as bytes,
         greatest(to_timestamp((w.metadata->'watch'->>'lastViewedAt')::bigint), (select max(stopped_at) from play_history where work_id = w.id and complete)) as "lastWatchedAt",
         coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath"
       from retention_item ri join work w on w.id = ri.work_id
       left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
       order by ri.status = 'queued' desc, ri.expires_at asc`,
    );
    const now = Date.now();
    return {
      config: cfg,
      items: rows.map((r) => ({ ...r, daysLeft: Math.max(0, Math.ceil((Date.parse(r.expiresAt) - now) / 86_400_000)) })),
    };
  });
  app.post<{ Params: { workId: string } }>('/api/retention/:workId/keep', { schema: { params: { type: 'object', properties: { workId: { type: 'string', format: 'uuid' } } } } }, async (req) => {
    await rescueFromRetention(db, req.params.workId, { permanent: true, fetch: f });
    return { ok: true };
  });
  app.post<{ Params: { workId: string } }>('/api/retention/:workId/unkeep', { schema: { params: { type: 'object', properties: { workId: { type: 'string', format: 'uuid' } } } } }, async (req) => {
    await db.query(`delete from retention_item where work_id = $1 and status = 'kept'`, [req.params.workId]);
    return { ok: true };
  });
  app.post<{ Params: { workId: string } }>('/api/retention/:workId/recycle', { schema: { params: { type: 'object', properties: { workId: { type: 'string', format: 'uuid' } } } } }, async (req) => {
    const r = await recycleWork(db, req.params.workId);
    await syncLeavingSoonCollections(db, f);
    return { ok: true, ...r };
  });
  app.post('/api/retention/sync', async () => runRetention(db, f));

  attentionActions['retention-remove'] = async (d, p) => {
    const ids = (p.workIds as string[]) ?? [];
    for (const id of ids) await recycleWork(d, id);
    await syncLeavingSoonCollections(d, f);
    return `Moved ${ids.length} ${ids.length === 1 ? 'title' : 'titles'} to the recycle folder.`;
  };

  // ---------- Backups (pg_dump custom format), restore, and daily backups to a folder ----------
  app.get('/api/backup', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can download backups' });
    const dump = spawn(pgBin('pg_dump'), ['--format=custom', '--no-owner'], { stdio: ['ignore', 'pipe', 'pipe'], env: pgToolEnv() });
    dump.stderr.resume();
    dump.on('error', () => undefined);
    const killOnAbort = () => {
      if (!reply.raw.writableFinished && dump.exitCode === null && !dump.killed) dump.kill('SIGTERM');
    };
    reply.raw.once('close', killOnAbort);
    dump.once('close', () => reply.raw.off('close', killOnAbort));
    reply.header('content-type', 'application/octet-stream').header('content-disposition', `attachment; filename="muse-${new Date().toISOString().slice(0, 10)}.dump"`);
    return reply.send(dump.stdout);
  });

  app.get('/api/settings/backup', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view backup settings' });
    return (await getSetting(db, 'backup')) ?? { dir: '', keep: 7 };
  });
  app.put<{ Body: { dir: string; keep: number } }>('/api/settings/backup', {
    schema: { body: { type: 'object', required: ['dir', 'keep'], properties: { dir: { type: 'string' }, keep: { type: 'integer', minimum: 1, maximum: 365 } } } },
  }, async (req) => {
    await setSetting(db, 'backup', req.body);
    return { ok: true };
  });

  // Restore replaces everything in the database. A safety backup is written first so it can be reversed.
  // Encapsulate the 4 GiB octet-stream parser so only /api/backup/restore accepts large binary uploads.
  let restoreInFlight = false;
  app.register(async (restoreScope) => {
    restoreScope.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 4 * 2 ** 30 }, (_req, body, done) => done(null, body));
    restoreScope.post('/api/backup/restore', async (req, reply) => {
      if (restoreInFlight) return reply.code(409).send({ error: 'A backup restore is already in progress' });
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.subarray(0, 5).toString() !== 'PGDMP') return reply.code(400).send({ error: 'That isn’t a MUSE backup file' });
      const dir = (await getSetting<{ dir: string }>(db, 'backup'))?.dir || tmpdir();
      const safety = join(dir, `muse-before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
      const file = join(tmpdir(), `muse-restore-${randomUUID()}.dump`);
      restoreInFlight = true;
      try {
        await mkdir(dir, { recursive: true });
        await dumpToFile(safety);
        await writeFile(file, body, { mode: 0o600 });
        const pgEnv = pgToolEnv();
        await runPg('pg_restore', ['--clean', '--if-exists', '--no-owner', '--single-transaction', '--dbname', pgEnv.PGDATABASE || 'postgres', file]);
      } catch (err) {
        return reply.code(500).send({ error: `Restore failed, nothing was changed: ${sanitizeErrorMessage(err, 300)}` });
      } finally {
        restoreInFlight = false;
        await rm(file, { force: true });
      }
      await plexClientId(db); // the backup's client ID (or a new one) from now on, not the one read at start-up
      await logActivity(db, { kind: 'restore', message: `Restored a backup. The previous state was saved to ${safety}` });
      return { ok: true, safetyBackup: safety };
    });
  });
}

/** Postgres client tools; resolves PG_BIN, MUSE_PG_BIN, bundled desktop postgres/bin, or PATH. */
const pgBin = (name: 'pg_dump' | 'pg_restore') => resolveBin(name);

/** Builds PG* env vars from DATABASE_URL so DB credentials are never exposed in process argv (`ps` / `/proc`). */
function pgToolEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const raw = process.env.DATABASE_URL;
  if (!raw) return env;
  try {
    const u = new URL(raw);
    if (u.hostname) env.PGHOST = u.hostname;
    if (u.port) env.PGPORT = u.port;
    if (u.username) env.PGUSER = decodeURIComponent(u.username);
    if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
    const dbName = u.pathname.replace(/^\/+/, '');
    if (dbName) env.PGDATABASE = decodeURIComponent(dbName);
    const sslmode = u.searchParams.get('sslmode');
    if (sslmode) env.PGSSLMODE = sslmode;
  } catch {
    // Fallback to existing PG* env vars if DATABASE_URL is not a standard URI.
  }
  return env;
}

async function runPg(name: 'pg_dump' | 'pg_restore', args: string[], out?: NodeJS.WritableStream): Promise<void> {
  const p = spawn(pgBin(name), args, { stdio: ['ignore', out ? 'pipe' : 'ignore', 'pipe'], env: pgToolEnv() });
  let err = '';
  p.stderr!.on('data', (d) => { if (err.length < 16_384) err += d; });
  const exitPromise = new Promise<void>((res, rej) => {
    p.on('error', rej);
    p.on('close', (code) => (code === 0 ? res() : rej(new Error(sanitizeErrorMessage(err.trim() || `${name} exited with ${code}`, 400)))));
  });
  if (out) {
    try {
      await Promise.all([pipeline(p.stdout!, out), exitPromise]);
    } catch (pipeErr) {
      if (p.exitCode === null && !p.killed) p.kill('SIGTERM');
      await exitPromise.catch(() => undefined);
      throw pipeErr;
    }
  } else {
    await exitPromise;
  }
}

export async function dumpToFile(path: string) {
  // The whole database, accounts included: the owner's eyes only. Written to a new private file beside it (`wx`: it
  // must not exist, so nobody else's file is written into and the mode is ours) and moved into place when the dump
  // is whole, so a dump that fails leaves the backup that was there.
  const part = `${path}.${randomUUID()}.part`;
  try {
    await runPg('pg_dump', ['--format=custom', '--no-owner'], createWriteStream(part, { mode: 0o600, flags: 'wx' }));
    await rename(part, path);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
}

/** Daily: a backup into the chosen folder, keeping the newest N. */
export async function backupJob(db: pg.Pool) {
  const cfg = await getSetting<{ dir: string; keep: number }>(db, 'backup');
  if (!cfg?.dir) return;
  await mkdir(cfg.dir, { recursive: true });
  await dumpToFile(join(cfg.dir, `muse-${new Date().toISOString().slice(0, 10)}.dump`));
  const old = (await readdir(cfg.dir)).filter((f) => /^muse-\d{4}-\d{2}-\d{2}\.dump$/.test(f)).sort().reverse().slice(cfg.keep || 7);
  for (const f of old) await rm(join(cfg.dir, f), { force: true });
}

async function vapid(db: pg.Pool) {
  let k = await getSetting<{ publicKey: string; privateKey: string }>(db, 'vapid');
  if (!k) {
    k = generateVapidKeys();
    await setSetting(db, 'vapid', sealFields(k));
  }
  return k;
}

/** Daily: queues watched titles into Leaving Soon, syncs Plex collections, and recycles or suggests expired ones. */
export async function retentionJob(db: pg.Pool, f?: Fetch) {
  await runRetention(db, f);
}
