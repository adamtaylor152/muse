import { explainFailure } from './explain.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { basename, dirname, win32 } from 'node:path';
import {
  checkPin, createPin, findPlexConnection, HttpError, JellyfinServer, parseEmbyWebhook, parseJellyfinWebhook, parsePlexWebhook, plexResources, plexUser, PlexServer, SubsonicServer,
  type Alias as MsAlias, type Fetch, type JellyfinItem, type MediaServerEvent, type PlexItem, type SubsonicSong,
} from '@muse/mediaserver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, resolve, setSetting } from './jobs.ts';
import { notifyHook } from './acquire.ts';
import { can } from './auth.ts';
import { accountToken, plexClientId, setAccountToken } from './identity.ts';
import { REDACT_KEYS, redactUrlCredentials, sanitizeErrorMessage, seal, sealFields, SECRET_KEYS, unseal } from './secrets.ts';
import { upsertWork, workForAliases, type Alias } from './library.ts';
import { playTarget } from './video.ts';
import { isAbsoluteCrossPlatform } from './paths.ts';
import { pokeActivity } from './plays.ts';

/** "MUSE sees /mnt/media/movies, the media server sees /data/movies." */
export type FolderMapping = { from: string; to: string };
export type ServerRow = {
  id: string; kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string;
  settings: { url: string; token?: string; apiKey?: string; username?: string; password?: string; machineId?: string; connections?: string[]; folders?: FolderMapping[] };
};

export { SECRET_KEYS } from './secrets.ts';
/** Settings as the browser sees them: secrets replaced recursively by a flag. */
const URL_FIELD_RE = /^(url|proxyUrl|flaresolverrUrl|brokerUrl)$/i;
function redactValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, val]) => {
        if (REDACT_KEYS.test(k) && val) return [k, { set: true }];
        if (URL_FIELD_RE.test(k) && typeof val === 'string') return [k, redactUrlCredentials(val)];
        return [k, redactValue(val)];
      }),
    );
  }
  return v;
}
export const redact = (s: Record<string, unknown>) => redactValue(s) as Record<string, unknown>;

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

/** Reads (or atomically initializes and seals) the global inbound media webhook secret. */
export async function getWebhookSecret(db: pg.Pool): Promise<string> {
  const candidate = randomBytes(18).toString('base64url');
  await db.query(
    `insert into setting (key, value) values ('webhook.secret', $1::jsonb) on conflict (key) do nothing`,
    [JSON.stringify(seal(candidate))],
  );
  const stored = await getSetting<string>(db, 'webhook.secret');
  return stored ? unseal(stored) : candidate;
}

export function connect(row: ServerRow, fetchImpl?: Fetch) {
  const s = row.settings;
  if (row.kind === 'plex') return new PlexServer({ url: s.url, token: s.token ?? '', product: 'MUSE', fetch: fetchImpl });
  if (row.kind === 'subsonic') return new SubsonicServer({ url: s.url, username: s.username ?? '', password: s.password ?? '', fetch: fetchImpl });
  return new JellyfinServer({ url: s.url, flavor: row.kind, ...(s.apiKey ? { apiKey: s.apiKey } : { username: s.username ?? '', password: s.password ?? '' }), fetch: fetchImpl } as ConstructorParameters<typeof JellyfinServer>[0]);
}

/**
 * Runs `fn` against a Plex server. If its address stops answering, asks plex.tv for the server's current addresses,
 * tries them all, saves the best one that answers and runs `fn` again. Servers added by address (no machine ID) don't move.
 */
export async function withPlex<T>(db: pg.Pool, row: ServerRow, fetchImpl: Fetch | undefined, fn: (plex: PlexServer) => Promise<T>): Promise<T> {
  try {
    return await fn(connect(row, fetchImpl) as PlexServer);
  } catch (err) {
    if (err instanceof HttpError || !row.settings.machineId) throw err; // it answered: another address won't help
    const s = row.settings;
    const account = await accountToken(db);
    const fresh = account ? await plexResources(account, { fetch: fetchImpl }).then((rs) => rs.find((r) => r.clientIdentifier === s.machineId)?.connections.map((c) => c.uri), () => undefined) : undefined;
    const connections = fresh?.length ? fresh : s.connections ?? [];
    const url = await findPlexConnection(connections, s.token ?? '', { machineId: s.machineId, fetch: fetchImpl });
    if (!url) throw err;
    row.settings = { ...s, url, connections };
    await db.query(`update media_server set settings = settings || $2::jsonb where id = $1`, [row.id, { url, connections }]);
    await logActivity(db, { kind: 'media-server-moved', message: `${row.name} stopped answering at its old address; MUSE now uses ${new URL(url).host}`, data: { serverId: row.id } });
    return fn(connect(row, fetchImpl) as PlexServer);
  }
}

/** A MUSE path as the media server sees it: the longest matching folder mapping wins. Windows servers get backslashes. */
export function toServerPath(path: string, maps: FolderMapping[] = []) {
  const trim = (p: string) => p.replace(/[\\/]+$/, '');
  const m = maps
    .filter((x) => {
      const f = trim(x.from);
      return path === f || path.startsWith(`${f}/`) || path.startsWith(`${f}\\`);
    })
    .sort((a, b) => b.from.length - a.from.length)[0];
  if (!m) return path;
  const out = trim(m.to) + path.slice(trim(m.from).length);
  return m.to.includes('\\') ? out.replace(/\//g, '\\') : out.replace(/\\/g, '/');
}

/** A media server path as MUSE sees it: toServerPath backwards. Unmapped paths come back as they are. */
export function fromServerPath(path: string, maps: FolderMapping[] = []) {
  const trim = (p: string) => p.replace(/[\\/]+$/, '');
  const m = maps.filter((x) => path === trim(x.to) || path.startsWith(`${trim(x.to)}/`) || path.startsWith(`${trim(x.to)}\\`)).sort((a, b) => b.to.length - a.to.length)[0];
  if (!m) return path;
  const out = trim(m.from) + path.slice(trim(m.to).length);
  return m.from.includes('\\') ? out.replace(/\//g, '\\') : out.replace(/\\/g, '/');
}

/** The library folder that holds a server path, if any. */
export const folderFor = (path: string, locations: string[]) =>
  locations.find((l) => { const t = l.replace(/[\\/]+$/, ''); return path === t || path.startsWith(t + (t.includes('\\') ? '\\' : '/')); });

/** Mapping suggestions: a MUSE library folder no server folder covers, and a server folder with the same name. */
export function suggestMappings(roots: string[], locations: string[], maps: FolderMapping[] = []): FolderMapping[] {
  const name = (p: string) => basename(p.replace(/\\/g, '/').replace(/\/+$/, '')).toLowerCase();
  return roots.filter((r) => !folderFor(toServerPath(r, maps), locations))
    .flatMap((r) => { const l = locations.find((x) => name(x) === name(r)); return l ? [{ from: r, to: l }] : []; });
}

/** Media servers name TMDB TV IDs under "series"; MUSE keeps them under "tv" like the TMDB API does. */
export const normalizeAliases = (aliases: MsAlias[]): Alias[] =>
  aliases
    .filter((a) => ['muse', 'tmdb', 'tvdb', 'imdb', 'musicbrainz'].includes(a.provider) && !('season' in a))
    .map((a) => ({ provider: a.provider, namespace: a.provider === 'tmdb' && a.namespace === 'series' ? 'tv' : a.namespace, value: String(a.value) }));

type SyncItem = {
  key: string; section: string; type: 'movie' | 'show' | 'episode' | 'artist' | 'album' | 'track'; parentKey?: string; parentTitle?: string;
  title: string; year?: number; season?: number; episode?: number;
  durationMs?: number; aliases: MsAlias[]; files: string[]; viewCount: number; lastViewedAt?: number; addedAt?: number;
  rating?: number; contentRating?: string; overview?: string;
};
const JF_TYPE: Record<string, SyncItem['type']> = {
  Movie: 'movie',
  Series: 'show',
  Episode: 'episode',
  MusicArtist: 'artist',
  MusicAlbum: 'album',
  Audio: 'track',
};

/** Episodes follow their show: same work, matching canonical MuseID first then season and episode number. */
export async function matchEpisodes(db: pg.Pool, serverId: string, showKey?: string) {
  await db.query(
    `update media_item e set work_id = s.work_id,
       unit_id = coalesce(
         (select u.id from unit u
          where u.work_id = s.work_id and u.kind = 'episode'
            and (
              (u.muse_id is not null and exists (
                select 1 from jsonb_array_elements(coalesce(e.guids, '[]'::jsonb)) g
                where g->>'provider' = 'muse' and lower(g->>'value') = lower(u.muse_id)
              ))
              or exists (
                select 1 from external_id ex, jsonb_array_elements(coalesce(e.guids, '[]'::jsonb)) g
                where ex.unit_id = u.id and ex.provider = 'muse'
                  and g->>'provider' = 'muse' and lower(g->>'value') = lower(ex.value)
              )
            )
          limit 1),
         (select u.id from unit u where u.work_id = s.work_id and u.kind = 'episode'
            and (u.numbering->'aired'->>'season')::int = e.season and (u.numbering->'aired'->>'episode')::int = e.episode limit 1)
       )
     from media_item s
     where e.server_id = $1 and e.type = 'episode' and s.server_id = e.server_id and s.key = e.parent_key and ($2::text is null or e.parent_key = $2)`,
    [serverId, showKey ?? null],
  );
  await db.query(`update media_item set match = case when unit_id is null then 'unmatched' else 'matched' end where server_id = $1 and type = 'episode' and ($2::text is null or parent_key = $2)`, [serverId, showKey ?? null]);
}

/** Tracks follow their album: same album work, matching canonical MuseID first then disc/track number (or title). */
export async function matchTracks(db: pg.Pool, serverId: string, albumKey?: string) {
  await db.query(
    `update media_item t set work_id = a.work_id,
       unit_id = coalesce(
         (select u.id from unit u
          where u.work_id = a.work_id and u.kind = 'track'
            and (
              (u.muse_id is not null and exists (
                select 1 from jsonb_array_elements(coalesce(t.guids, '[]'::jsonb)) g
                where g->>'provider' = 'muse' and lower(g->>'value') = lower(u.muse_id)
              ))
              or exists (
                select 1 from external_id ex, jsonb_array_elements(coalesce(t.guids, '[]'::jsonb)) g
                where ex.unit_id = u.id and ex.provider = 'muse'
                  and g->>'provider' = 'muse' and lower(g->>'value') = lower(ex.value)
              )
            )
          limit 1),
         (select u.id from unit u
          cross join lateral (
            select
              coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, (u.numbering->'track'->>'number')::int) as track_no,
              coalesce(case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end, (u.numbering->'disc'->>'number')::int, (u.numbering->'track'->>'disc')::int) as disc_no
          ) n
          where u.work_id = a.work_id and u.kind = 'track'
            and (
              (n.track_no = t.episode and (t.season is null or n.disc_no is null or n.disc_no = t.season))
              or lower(u.title) = lower(t.title)
            )
          order by
            case
              when n.track_no = t.episode and t.season is not null and n.disc_no is not null and n.disc_no = t.season then 0
              when n.track_no = t.episode and (t.season is null or n.disc_no is null) and lower(u.title) = lower(t.title) then 1
              when n.track_no = t.episode and (t.season is null or n.disc_no is null) then 2
              else 3
            end,
            n.disc_no nulls last,
            n.track_no nulls last
          limit 1)
       )
     from media_item a
     where t.server_id = $1 and t.type = 'track' and a.server_id = t.server_id and a.key = t.parent_key and ($2::text is null or t.parent_key = $2)`,
    [serverId, albumKey ?? null],
  );
  // Tracks whose album isn't in the library can still match a standalone track work by MuseID, recording MBID, or title + artist/album.
  await db.query(
    `update media_item t set work_id = (
       select w.id from work w
       where w.kind = 'track' and w.added_at is not null and w.status = 'active'
         and (
           (w.muse_id is not null and exists (
             select 1 from jsonb_array_elements(coalesce(t.guids, '[]'::jsonb)) g
             where g->>'provider' = 'muse' and lower(g->>'value') = lower(w.muse_id)
           ))
           or exists (
             select 1 from external_id e, jsonb_array_elements(t.guids) g
             where e.work_id = w.id and e.provider = 'musicbrainz' and e.namespace = 'recording' and e.status = 'current'
               and g->>'provider' = 'musicbrainz' and lower(g->>'value') = lower(e.value)
           )
           or (
             lower(w.title) = lower(t.title)
             and t.parent_title is not null
             and (
               lower(coalesce(w.metadata->>'artistName', '')) = lower(t.parent_title)
               or lower(coalesce(w.metadata->>'albumTitle', '')) = lower(t.parent_title)
             )
           )
         )
       limit 1
     )
     where t.server_id = $1 and t.type = 'track' and t.work_id is null and ($2::text is null or t.parent_key = $2)`,
    [serverId, albumKey ?? null],
  );
  await db.query(`update media_item set match = case when work_id is null then 'unmatched' else 'matched' end where server_id = $1 and type = 'track' and ($2::text is null or parent_key = $2)`, [serverId, albumKey ?? null]);
}

/** Direct "Play on Plex" / "Play on Jellyfin" / "Play on Subsonic" URL for a server item. */
export function playUrlFor(row: Pick<ServerRow, 'kind' | 'settings'>, key: string, machineId?: string): string | undefined {
  if (row.kind === 'plex') {
    const mid = machineId ?? row.settings.machineId;
    if (!mid) return undefined;
    return `https://app.plex.tv/desktop/#!/server/${encodeURIComponent(mid)}/details?key=${encodeURIComponent(`/library/metadata/${key}`)}`;
  }
  const base = row.settings.url.replace(/\/+$/, '');
  if (row.kind === 'subsonic') {
    const cleanKey = encodeURIComponent(key.replace(/^(artist|album):/, ''));
    const path = key.startsWith('artist:') ? `/app/#/artist/${cleanKey}/show` : key.startsWith('album:') ? `/app/#/album/${cleanKey}/show` : `/app/#/song`;
    return `${base}${path}`;
  }
  return row.kind === 'emby'
    ? `${base}/web/index.html#!/item?id=${encodeURIComponent(key)}`
    : `${base}/web/#/details?id=${encodeURIComponent(key)}`;
}

/** Marks approved/imported requests available once a media server confirms the title, and notifies each requester with a Play link. */
export async function confirmAvailableRequests(db: pg.Pool, row: Pick<ServerRow, 'id' | 'kind' | 'name' | 'settings'>, key: string, workId: string, machineId?: string) {
  const { rows: reqs } = await db.query<{ id: string; user_id: string | null }>(
    `update request set status = 'available' where work_id = $1 and status in ('approved', 'imported') returning id, user_id`,
    [workId],
  );
  if (!reqs.length) return 0;
  const url = playUrlFor(row, key, machineId);
  for (const r of reqs) {
    await notifyHook.send?.(db, {
      type: 'request.available',
      workId,
      userId: r.user_id ?? undefined,
      url,
      message: `Now live on ${row.name} and ready to play.`,
    });
  }
  return reqs.length;
}

/** Matches a Plex music artist or album to an existing MUSE work by MusicBrainz ID or title (and artist name for albums). */
async function matchMusicWork(db: pg.Pool, item: SyncItem, aliases: Alias[]): Promise<string | undefined> {
  if (aliases.length) {
    const byId = await workForAliases(db, aliases);
    if (byId) return byId;
  }
  if (item.type === 'artist') {
    const { rows: [r] } = await db.query<{ id: string }>(`select id from work where kind = 'artist' and lower(title) = lower($1) limit 1`, [item.title]);
    return r?.id;
  }
  if (item.type === 'album') {
    const releaseMbids = aliases.filter((a) => a.provider === 'musicbrainz' && a.namespace === 'release').map((a) => a.value.toLowerCase());
    if (releaseMbids.length) {
      const { rows: [byRelease] } = await db.query<{ id: string }>(
        `select id from work where kind = 'album' and lower(coalesce(metadata->'edition'->>'mbid', '')) = any ($1::text[]) limit 1`,
        [releaseMbids],
      );
      if (byRelease) return byRelease.id;
    }
    const { rows: [r] } = await db.query<{ id: string }>(
      `select id from work where kind = 'album' and lower(title) = lower($1)
       and ($2::text is null or lower(coalesce(metadata->>'artistName', '')) = lower($2)) limit 1`,
      [item.title, item.parentTitle ?? null],
    );
    return r?.id;
  }
  return undefined;
}

async function subsonicCall<T>(
  row: Pick<ServerRow, 'settings'>,
  endpoint: string,
  params: Record<string, string | undefined> = {},
  fetchImpl: Fetch = fetch,
): Promise<{ status: string; error?: { code: number; message: string } } & T> {
  const base = row.settings.url.replace(/\/+$/, '');
  const salt = randomBytes(6).toString('hex');
  const token = createHash('md5').update((row.settings.password ?? '') + salt).digest('hex');
  const qs = new URLSearchParams({ u: row.settings.username ?? '', t: token, s: salt, v: '1.16.1', c: 'MUSE', f: 'json' });
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, v);
  }
  const res = await fetchImpl(`${base}/rest/${endpoint}?${qs}`, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`Subsonic ${endpoint} failed (${res.status})`);
  const body = (await res.json()) as { 'subsonic-response'?: { status: string; error?: { code: number; message: string } } & T };
  const r = body['subsonic-response'];
  if (!r || r.status !== 'ok') throw new Error(r?.error?.message ?? `Subsonic ${endpoint} failed`);
  return r;
}

/** Pages through the full Subsonic album catalog; reports `complete: false` if any page or album request fails. */
async function readSubsonicCatalog(row: Pick<ServerRow, 'settings'>, fetchImpl?: Fetch): Promise<{ songs: SubsonicSong[]; complete: boolean; errors: string[] }> {
  const f = fetchImpl ?? fetch;
  const pageSize = 500;
  const albumIds: string[] = [];
  const seenAlbums = new Set<string>();
  const errors: string[] = [];
  let complete = true;

  for (let offset = 0; ; offset += pageSize) {
    let page: { id: string }[];
    try {
      const r = await subsonicCall<{ albumList2?: { album?: { id: string }[] } }>(
        row,
        'getAlbumList2.view',
        { type: 'alphabeticalByName', size: String(pageSize), offset: String(offset) },
        f,
      );
      page = r.albumList2?.album ?? [];
    } catch (err) {
      complete = false;
      errors.push((err as Error).message);
      break;
    }
    let added = 0;
    for (const alb of page) {
      if (!alb?.id || seenAlbums.has(alb.id)) continue;
      seenAlbums.add(alb.id);
      albumIds.push(alb.id);
      added++;
    }
    if (page.length < pageSize || added === 0) break;
  }

  const songs: SubsonicSong[] = [];
  for (const id of albumIds) {
    try {
      const d = await subsonicCall<{ album?: { song?: SubsonicSong[] } }>(row, 'getAlbum.view', { id }, f);
      if (d.album?.song) songs.push(...d.album.song);
    } catch (err) {
      complete = false;
      errors.push((err as Error).message);
    }
  }
  return { songs, complete, errors };
}

const serverSyncLocks = new Map<string, Promise<void>>();

/** Serializes overlapping media-sync / media-sync-quick jobs targeting the same server so bulk media_item writes never deadlock. */
async function withServerSyncLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
  const prev = serverSyncLocks.get(serverId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = prev.then(() => gate, () => gate);
  serverSyncLocks.set(serverId, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (serverSyncLocks.get(serverId) === tail) serverSyncLocks.delete(serverId);
  }
}

/** Retries PostgreSQL deadlock errors (40P01) on bulk media_item mutations when another worker or interactive match overlaps. */
export async function retryOnDeadlock<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== '40P01' || attempt >= maxAttempts) throw err;
      const delayMs = 40 * attempt + Math.floor(Math.random() * 60);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/**
 * Copies every movie, show, episode, artist, album and track on the media servers into media_item and matches them to
 * the library by IDs (or name for music); optionally adds missing titles. Items without a match are kept so they can
 * be matched by hand. `quick` skips Plex libraries that haven't changed since the last sync.
 */
export async function syncMediaServers(
  db: pg.Pool,
  opts: { importMissing?: boolean; quick?: boolean; forceDelta?: boolean; deltaThreshold?: number; serverId?: string; fetch?: Fetch } = {},
) {
  const deltaThreshold = opts.deltaThreshold ?? 500;
  const { rows } = opts.serverId
    ? await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [opts.serverId])
    : await db.query<ServerRow>(`select id, kind, name, settings from media_server`);
  let syncFailure: Error | undefined;
  for (const row of rows) {
    // Without a targeted serverId, quick sync only checks Plex sections whose updatedAt changed.
    if (opts.quick && !opts.serverId && row.kind !== 'plex') continue;
    await withServerSyncLock(row.id, async () => {
    const started = (await db.query<{ now: Date }>(`select now()`)).rows[0]!.now;
    const items: SyncItem[] = [];
    const synced: string[] = [];
    const fullSyncedSections: string[] = [];
    let fullServerCleanup = false;
    type SectionSyncMeta = { updatedAt?: number; cursor?: number };
    let sectionState: Record<string, SectionSyncMeta> = {};
    let machineId = row.settings.machineId;
    let subsonicErrors: string[] = [];
    if (row.kind === 'plex') {
      const [rawSeen, sectionCountRows] = await Promise.all([
        getSetting<Record<string, number | SectionSyncMeta>>(db, `media.sections:${row.id}`).then((v) => v ?? {}),
        opts.quick
          ? db.query<{ section_key: string; n: number }>(
            `select section_key, count(*)::int as n from media_item where server_id = $1 group by section_key`,
            [row.id],
          ).then((r) => r.rows)
          : Promise.resolve([] as { section_key: string; n: number }[]),
      ]);
      const sectionCounts = new Map(sectionCountRows.map((r) => [r.section_key, r.n]));
      const seen: Record<string, SectionSyncMeta> = {};
      for (const [k, v] of Object.entries(rawSeen)) {
        seen[k] = typeof v === 'number'
          ? { updatedAt: v }
          : { updatedAt: v?.updatedAt, cursor: typeof v?.cursor === 'number' && Number.isFinite(v.cursor) ? v.cursor : undefined };
      }
      // Not push(...got): a big library has more episodes than a call can take arguments.
      for (const it of await withPlex(db, row, opts.fetch, async (plex) => {
        if (!machineId) machineId = await plex.identity().then((i) => i.machineIdentifier, () => undefined);
        const got: SyncItem[] = [];
        synced.length = 0;
        fullSyncedSections.length = 0;
        sectionState = {};
        for (const section of await plex.sections()) {
          if (section.type !== 'movie' && section.type !== 'show' && section.type !== 'artist') continue;
          const prev = seen[section.key];
          if (opts.quick && !opts.forceDelta && section.updatedAt && prev?.updatedAt === section.updatedAt) {
            sectionState[section.key] = prev;
            continue;
          }
          // For large sections (>= deltaThreshold items) or explicit forceDelta, use Plex-clock-anchored incremental
          // delta queries to avoid re-fetching tens of thousands of episodes on every quick sync; small sections stay
          // full-scan (1-2 pages) so deletions are always caught immediately even if WebSocket was disconnected.
          const prevCursor = prev?.cursor;
          const useDelta = Boolean(
            opts.quick
            && prevCursor
            && prevCursor > 0
            && (opts.forceDelta || (sectionCounts.get(section.key) ?? 0) >= deltaThreshold),
          );
          const deltaSince = useDelta ? Math.max(0, prevCursor! - 300) : undefined;
          const delta = deltaSince !== undefined ? { updatedSince: deltaSince } : {};
          synced.push(section.key);
          if (deltaSince === undefined) fullSyncedSections.push(section.key);
          let maxPlexTs = Math.max(section.updatedAt ?? 0, prevCursor ?? 0);
          const trackTs = (i: PlexItem) => {
            if (i.updatedAt && i.updatedAt > maxPlexTs) maxPlexTs = i.updatedAt;
            if (i.addedAt && i.addedAt > maxPlexTs) maxPlexTs = i.addedAt;
          };
          const base = (i: PlexItem) => {
            trackTs(i);
            return {
              key: i.ratingKey, section: section.key, title: i.title, year: i.year, durationMs: i.duration, aliases: i.aliases, files: i.files,
              viewCount: i.viewCount, lastViewedAt: i.lastViewedAt, addedAt: i.addedAt,
              ...(i.rating !== undefined ? { rating: i.rating } : {}),
              ...(i.contentRating ? { contentRating: i.contentRating } : {}),
              ...(i.summary ? { overview: i.summary } : {}),
            };
          };
          for await (const i of plex.allItems(section.key, { type: section.type, ...delta })) got.push({ ...base(i), type: section.type });
          if (section.type === 'show') {
            for await (const i of plex.allItems(section.key, { type: 'episode', ...delta })) if (i.type === 'episode') got.push({ ...base(i), type: 'episode', parentKey: i.grandparentRatingKey, parentTitle: i.grandparentTitle, season: i.parentIndex, episode: i.index });
          } else if (section.type === 'artist') {
            for await (const i of plex.allItems(section.key, { type: 'album', ...delta })) if (i.type === 'album') got.push({ ...base(i), type: 'album', parentKey: i.parentRatingKey, parentTitle: i.parentTitle });
            for await (const i of plex.allItems(section.key, { type: 'track', ...delta })) if (i.type === 'track') got.push({ ...base(i), type: 'track', parentKey: i.parentRatingKey, parentTitle: i.parentTitle, season: i.parentIndex, episode: i.index });
          }
          sectionState[section.key] = {
            ...(section.updatedAt ? { updatedAt: section.updatedAt } : {}),
            ...(maxPlexTs > 0 ? { cursor: maxPlexTs } : {}),
          };
        }
        return got;
      })) items.push(it);
    } else if (row.kind === 'subsonic') {
      const catalog = await readSubsonicCatalog(row, opts.fetch);
      subsonicErrors = catalog.errors;
      const seenArtists = new Set<string>();
      const seenAlbums = new Set<string>();
      for (const s of catalog.songs) {
        if (s.artistId && s.artist && !seenArtists.has(s.artistId)) {
          seenArtists.add(s.artistId);
          items.push({ key: `artist:${s.artistId}`, section: 'all', type: 'artist', title: s.artist, aliases: [], files: [], viewCount: 0 });
        }
        if (s.albumId && s.album && !seenAlbums.has(s.albumId)) {
          seenAlbums.add(s.albumId);
          items.push({ key: `album:${s.albumId}`, section: 'all', type: 'album', parentKey: s.artistId ? `artist:${s.artistId}` : undefined, parentTitle: s.artist, title: s.album, year: s.year, aliases: [], files: [], viewCount: 0 });
        }
        items.push({
          key: s.id, section: 'all', type: 'track', parentKey: s.albumId ? `album:${s.albumId}` : undefined, parentTitle: s.artist,
          title: s.title, year: s.year, season: s.discNumber ?? 1, episode: s.track, durationMs: s.duration ? s.duration * 1000 : undefined,
          aliases: s.musicBrainzId ? [{ provider: 'musicbrainz', namespace: 'recording', value: s.musicBrainzId }] : [],
          files: s.path ? [s.path] : [], viewCount: 0,
        });
      }
      if (catalog.complete) {
        synced.push('all');
        fullSyncedSections.push('all');
        await resolve(db, `ms-sync:${row.id}`);
      } else {
        await raise(db, {
          kind: 'media-server-sync',
          title: `Couldn’t finish syncing ${row.name}`,
          detail: `${subsonicErrors[0] ?? 'Catalog read was incomplete'} (${subsonicErrors.length} ${subsonicErrors.length === 1 ? 'request' : 'requests'} failed). Existing library matches were kept; try syncing again.`,
          actions: [{ label: 'Sync again', action: 'media-sync' }, { label: 'Dismiss', action: 'dismiss' }],
          dedupeKey: `ms-sync:${row.id}`,
        });
        syncFailure ??= new Error(`Subsonic sync incomplete for ${row.name}: ${subsonicErrors[0] ?? 'catalog read failed'}`);
      }
    } else {
      const jf = connect(row, opts.fetch) as JellyfinServer;
      const libs = await jf.libraries().catch(() => []);
      const normPath = (p: string) => {
        const s = p.replace(/\\/g, '/').replace(/\/+$/, '');
        return /^[a-z]:\//i.test(s) || s.startsWith('//') ? s.toLowerCase() : s;
      };
      const libLocations = libs
        .filter((l) => Boolean(l.id))
        .flatMap((l) => l.locations.map((loc) => ({ id: l.id, loc: normPath(loc) })).filter((x) => x.loc.length > 0))
        .sort((a, b) => b.loc.length - a.loc.length);
      const sectionForPath = (p?: string) => {
        if (!p || !libLocations.length) return 'all';
        const np = normPath(p);
        const hit = libLocations.find((x) => np === x.loc || np.startsWith(`${x.loc}/`));
        return hit?.id ?? 'all';
      };
      const jfRaw: JellyfinItem[] = [];
      for (let start = 0; ; start += 500) {
        const page = await jf.items({ includeItemTypes: ['Movie', 'Series', 'Episode', 'MusicArtist', 'MusicAlbum', 'Audio'], startIndex: start, limit: 500 });
        jfRaw.push(...page.items);
        if (page.items.length < 500) break;
      }
      const jfById = new Map(jfRaw.map((i) => [i.id, i]));
      for (const i of jfRaw) {
        const type = JF_TYPE[i.type];
        if (!type) continue;
        const parentKey = type === 'episode'
          ? (i.seriesId ?? i.parentId)
          : type === 'track'
            ? (i.albumId ?? i.parentId)
            : type === 'album'
              ? (i.albumArtistId ?? i.parentId)
              : undefined;
        const parent = parentKey ? jfById.get(parentKey) : undefined;
        const parentTitle = type === 'episode'
          ? (i.seriesName ?? parent?.name)
          : type === 'album'
            ? (i.albumArtist ?? (parent?.type === 'MusicArtist' ? parent.name : undefined))
            : type === 'track'
              ? (i.album ?? (parent?.type === 'MusicAlbum' ? parent.name : undefined))
              : undefined;
        const section = sectionForPath(i.path ?? parent?.path);
        const parsedPlayed = i.lastPlayedAt ? Date.parse(i.lastPlayedAt) : NaN;
        const parsedAdded = i.addedAt ? Date.parse(i.addedAt) : NaN;
        items.push({
          key: i.id,
          section,
          type,
          parentKey,
          parentTitle,
          title: i.name,
          year: i.year,
          season: type === 'episode' || type === 'track' ? i.parentIndexNumber : undefined,
          episode: type === 'episode' || type === 'track' ? i.indexNumber : undefined,
          durationMs: i.durationMs,
          aliases: i.aliases,
          files: i.path ? [i.path] : [],
          viewCount: i.playCount ?? 0,
          lastViewedAt: Number.isFinite(parsedPlayed) ? Math.floor(parsedPlayed / 1000) : undefined,
          addedAt: Number.isFinite(parsedAdded) ? Math.floor(parsedAdded / 1000) : undefined,
          ...(i.rating !== undefined ? { rating: i.rating } : {}),
          ...(i.contentRating ? { contentRating: i.contentRating } : {}),
          ...(i.overview ? { overview: i.overview } : {}),
        });
      }
      fullServerCleanup = true;
      synced.push('all');
    }
    if (opts.quick && !synced.length) return;

    // Copy what the server has; a match someone made by hand (or an ignore) survives. One row per key, sorted deterministically to prevent lock-order deadlocks.
    const unique = [...new Map(items.map((i) => [i.key, i])).values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (let i = 0; i < unique.length; i += 500) {
      const batch = JSON.stringify(unique.slice(i, i + 500));
      await retryOnDeadlock(() => db.query(
        `insert into media_item (server_id, key, section_key, type, parent_key, parent_title, title, year, season, episode, duration_ms, guids, files, added_at, seen_at)
         select $1, x.key, x.section, x.type, x."parentKey", x."parentTitle", x.title, x.year, x.season, x.episode, x."durationMs", coalesce(x.aliases, '[]'),
                array(select jsonb_array_elements_text(coalesce(x.files, '[]'))), to_timestamp(x."addedAt"), now()
         from jsonb_to_recordset($2::jsonb) as x(key text, section text, type text, "parentKey" text, "parentTitle" text, title text, year int, season int, episode int, "durationMs" int, aliases jsonb, files jsonb, "addedAt" bigint)
         on conflict (server_id, key) do update set section_key = excluded.section_key, type = excluded.type, parent_key = excluded.parent_key, parent_title = excluded.parent_title, title = excluded.title,
           year = excluded.year, season = excluded.season, episode = excluded.episode, duration_ms = excluded.duration_ms, guids = excluded.guids, files = excluded.files,
           added_at = excluded.added_at, seen_at = now()`,
        [row.id, batch],
      ));
    }
    const kept = new Set((await db.query<{ key: string }>(`select key from media_item where server_id = $1 and match in ('manual', 'ignored')`, [row.id])).rows.map((r) => r.key));

    let matched = 0, added = 0;
    for (const i of unique) {
      if (i.type === 'episode' || i.type === 'track' || kept.has(i.key)) continue;
      const isMusic = i.type === 'artist' || i.type === 'album';
      const kind = i.type === 'movie' ? 'movie' : i.type === 'show' ? 'series' : i.type;
      const aliases = normalizeAliases(i.aliases);
      let workId = isMusic ? await matchMusicWork(db, i, aliases) : (aliases.length ? await workForAliases(db, aliases) : undefined);
      if (!workId && !isMusic && aliases.length && opts.importMissing) {
        const dir = kind === 'movie' && i.files[0] ? dirname(i.files[0]) : null;
        // A folder holds one title in MUSE: films sharing a folder (a flat Movies folder) come in without one, like imports do.
        const path = dir && !(await db.query(`select 1 from work where path = $1`, [dir])).rowCount ? dir : null;
        const w = await upsertWork(db, { kind, title: i.title, year: i.year, aliases, path, monitored: false }); // in the library, but nothing to download until someone asks
        const metaSeed: Record<string, unknown> = {};
        if (i.rating !== undefined) metaSeed.vote_average = i.rating;
        if (i.contentRating) metaSeed.certification = i.contentRating;
        if (i.overview) metaSeed.overview = i.overview;
        if (Object.keys(metaSeed).length) {
          await db.query(`update work set metadata = $2::jsonb || metadata where id = $1`, [w.id, metaSeed]);
        }
        const hasTmdbId = aliases.some((a) => a.provider === 'tmdb' && /^\d+$/.test(a.value));
        if (!hasTmdbId) {
          await enqueue(db, 'refresh-metadata', { workId: w.id }, { dedupeKey: `refresh-metadata:${w.id}` });
        }
        workId = w.id;
        added++;
      }
      await retryOnDeadlock(() => db.query(`update media_item set work_id = $3, match = $4 where server_id = $1 and key = $2`, [row.id, i.key, workId ?? null, workId ? 'matched' : 'unmatched']));
      if (!workId) continue;
      matched++;
      await linkServerItem(db, row, i.key, workId);
      const syncPatch: Record<string, unknown> = { watch: { viewCount: i.viewCount, lastViewedAt: i.lastViewedAt ?? null } };
      await db.query(
        `update work set metadata = (
           case when $3::jsonb <> '{}'::jsonb then $3::jsonb || metadata else metadata end
         ) || $2::jsonb where id = $1`,
        [
          workId,
          syncPatch,
          {
            ...(i.rating !== undefined ? { vote_average: i.rating } : {}),
            ...(i.contentRating ? { certification: i.contentRating } : {}),
            ...(i.overview ? { overview: i.overview } : {}),
          },
        ],
      );
      if (!isMusic) await confirmAvailableRequests(db, row, i.key, workId, machineId);
    }
    if (added > 0) {
      await enqueue(db, 'backfill-metadata', {}, { dedupeKey: 'schedule:backfill-metadata' });
    }
    await retryOnDeadlock(() => matchEpisodes(db, row.id));
    await retryOnDeadlock(() => matchTracks(db, row.id));
    // Gone from the server (full server for Jellyfin/Emby since every library is read; only full-synced sections for Plex/Subsonic — incremental delta syncs preserve untouched items).
    if (fullServerCleanup) {
      await retryOnDeadlock(() => db.query(`delete from media_item where server_id = $1 and seen_at < $2`, [row.id, started]));
    } else if (fullSyncedSections.length) {
      await retryOnDeadlock(() => db.query(`delete from media_item where server_id = $1 and section_key = any ($2) and seen_at < $3`, [row.id, fullSyncedSections, started]));
    }
    if (row.kind === 'plex') await setSetting(db, `media.sections:${row.id}`, sectionState);

    const unmatched = (await db.query<{ n: number }>(`select count(*)::int as n from media_item where server_id = $1 and match = 'unmatched' and type not in ('episode', 'track')`, [row.id])).rows[0]!.n;
    if (unmatched) {
      await raise(db, {
        kind: 'media-server-unmatched', tone: 'info', title: `${unmatched} ${unmatched === 1 ? 'title' : 'titles'} on ${row.name} aren’t matched to the library`,
        detail: `Add them to the library (as not wanted, so nothing downloads), match them by hand in Settings → Plex and Jellyfin → Unmatched, or fix the match in ${row.kind === 'plex' ? 'Plex' : 'your media server'} and sync again.`,
        actions: [{ label: 'Add them to the library', action: 'media-import' }, { label: 'Sync again', action: 'media-sync' }, { label: 'Ignore', action: 'dismiss' }], dedupeKey: `ms-unmatched:${row.id}`,
      });
    } else await resolve(db, `ms-unmatched:${row.id}`);
    if (!opts.quick || added || items.length) {
      await logActivity(db, { kind: 'media-sync', message: `Synced ${row.name}: ${matched} matched${added ? `, ${added} added to the library` : ''}${unmatched ? `, ${unmatched} not matched` : ''}${subsonicErrors.length ? ` (${subsonicErrors.length} failed)` : ''}`, data: { serverId: row.id, matched, added, unmatched, items: items.length, ...(subsonicErrors.length ? { errors: subsonicErrors.length } : {}) } });
    }
    });
  }
  if (syncFailure) throw syncFailure;
}

/** The server's ID for a title, so "Play on Plex" links and webhooks find it. */
async function linkServerItem(db: pg.Pool, row: Pick<ServerRow, 'id' | 'kind'>, key: string, workId: string) {
  await db.query(
    `insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4) on conflict (provider, namespace, value) do update set work_id = excluded.work_id, last_seen = now()`,
    [row.kind, row.id, key, workId],
  );
}

/**
 * Asks every media server to rescan just the folders that changed, as it sees them (folder mappings). A folder Plex
 * has no library for gets a whole-library scan instead, and a note asking for a mapping.
 */
export async function refreshMediaServers(db: pg.Pool, paths: string[], fetchImpl?: Fetch) {
  const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server`);
  for (const row of rows) {
    const mapped = [...new Set(paths.map((p) => toServerPath(p, row.settings.folders)))];
    try {
      if (row.kind === 'plex') {
        const missed = await withPlex(db, row, fetchImpl, async (plex) => {
          const sections = await plex.sections();
          const missed: string[] = [];
          for (const p of mapped) {
            const s = sections.find((x) => folderFor(p, x.locations));
            if (s) await plex.refreshPath(s.key, p);
            else missed.push(p);
          }
          if (missed.length) for (const s of sections.filter((x) => x.type === 'movie' || x.type === 'show' || x.type === 'artist')) await plex.refreshPath(s.key);
          return missed;
        });
        if (missed.length) {
          await raise(db, {
            kind: 'media-server-paths', tone: 'info', // The folder's name in the title, its full path in the detail: a long path is not a headline. win32 splits on both slashes.
            title: `${row.name} has no library folder for “${win32.basename(missed[0]!)}”${missed.length > 1 ? ` and ${missed.length - 1} more` : ''}`,
            detail: `Muse 360 scanned every library on it instead, which is slower. The folder is ${missed[0]}. If Plex sees your files under a different path, add a folder mapping in Settings, under Plex and Jellyfin.`,
            actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-paths:${row.id}`,
          });
        }
      } else if (row.kind === 'subsonic') {
        await (connect(row, fetchImpl) as SubsonicServer).startScan();
      } else await (connect(row, fetchImpl) as JellyfinServer).refreshPaths(mapped);
    } catch (err) {
      await raise(db, { kind: 'media-server-down', title: `Couldn’t reach ${row.name}`, cause: err, detail: explainFailure(err, row.kind, row.name), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-down:${row.id}` });
    }
  }
}

const pending = new Set<string>();
let flush: ReturnType<typeof setTimeout> | undefined;
/**
 * Imports come in bursts (a season pack is one call per episode), so folders are collected for a few seconds and each
 * scanned once. A folder inside another one on the list is left to the outer scan.
 * ponytail: in memory, so a crash in those seconds loses the scan; the 6-hourly sync and Plex's own scanner catch it.
 */
export function queueRefresh(db: pg.Pool, paths: string[], opts: { delayMs?: number; fetch?: Fetch } = {}) {
  for (const p of paths) pending.add(p);
  flush ??= setTimeout(() => {
    const all = [...pending];
    pending.clear();
    flush = undefined;
    const outer = all.filter((p) => !all.some((q) => q !== p && p.startsWith(`${q}/`)));
    refreshMediaServers(db, outer, opts.fetch).catch((err) => console.error('Media server scan failed:', (err as Error).message));
  }, opts.delayMs ?? 5000);
}

async function applyWebhook(db: pg.Pool, e: MediaServerEvent | null, sourceKind?: 'plex' | 'jellyfin' | 'emby') {
  if (!e) return;
  if (e.event === 'library.new') {
    if (sourceKind === 'jellyfin' || sourceKind === 'emby') {
      const { rows } = await db.query<{ id: string }>(`select id from media_server where kind = $1`, [sourceKind]);
      for (const r of rows) {
        await enqueue(db, 'media-sync-quick', { serverId: r.id }, { dedupeKey: `media-sync-quick:${r.id}`, runAfter: new Date(Date.now() + 60_000) });
      }
    } else {
      await enqueue(db, 'media-sync-quick', {}, { dedupeKey: 'media-sync-quick', runAfter: new Date(Date.now() + 60_000) });
    }
  }
  if (['media.play', 'media.pause', 'media.resume', 'media.stop', 'media.scrobble'].includes(e.event)) pokeActivity();
  if (e.event === 'media.scrobble') {
    const workId = await workForAliases(db, normalizeAliases(e.guids));
    if (workId) await db.query(`update work set metadata = metadata || jsonb_build_object('watch', jsonb_build_object('viewCount', coalesce((metadata->'watch'->>'viewCount')::int, 0) + 1, 'lastViewedAt', extract(epoch from now())::bigint)) where id = $1`, [workId]);
  }
}

export function mediaServerRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  const clientId = () => plexClientId(db);
  const webhookSecret = () => getWebhookSecret(db);

  // Plex sign-in: the browser opens authUrl, then polls the pin via POST until Plex hands over a token (kept server-side).
  const SERVER_PLEX_PIN_COOKIE = 'muse_server_plex_pin';
  const serverPlexPins = new Map<number, { ownerId: string | null; nonceHash: string; expiresAt: number }>();
  const hashPinNonce = (v: string) => createHash('sha256').update(v).digest('hex');
  const readPinCookie = (req: FastifyRequest, name: string) => {
    const raw = req.headers.cookie;
    if (!raw) return undefined;
    for (const part of raw.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return undefined;
  };
  const pinHashEqual = (a: string, b: string) => {
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    return ba.length === bb.length && timingSafeEqual(ba, bb);
  };
  const securePinCookie = (req: FastifyRequest) =>
    process.env.COOKIE_SECURE === 'true'
    || req.protocol === 'https'
    || String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase() === 'https';
  const appendPinCookie = (reply: FastifyReply, value: string) => {
    const prev = reply.getHeader('set-cookie');
    const next = Array.isArray(prev) ? [...prev.map(String), value] : prev ? [String(prev), value] : value;
    reply.header('set-cookie', next);
  };
  const pruneServerPins = () => {
    const now = Date.now();
    for (const [k, v] of serverPlexPins) {
      if (v.expiresAt <= now) serverPlexPins.delete(k);
    }
  };

  app.post('/api/plex/pin', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can connect the server Plex account' });
    pruneServerPins();
    const pin = await createPin({ clientId: await clientId(), product: 'MUSE', fetch: fetchImpl });
    const nonce = randomBytes(24).toString('base64url');
    serverPlexPins.set(pin.id, { ownerId: req.user?.id ?? null, nonceHash: hashPinNonce(nonce), expiresAt: Date.now() + 10 * 60_000 });
    appendPinCookie(
      reply,
      `${SERVER_PLEX_PIN_COOKIE}=${nonce}; Path=/api/plex/pin; HttpOnly; SameSite=Lax; Max-Age=600${securePinCookie(req) ? '; Secure' : ''}`,
    );
    return { id: pin.id, authUrl: pin.authUrl };
  });

  app.post<{ Params: { id: string } }>('/api/plex/pin/:id', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can connect the server Plex account' });
    pruneServerPins();
    const pinId = Number(req.params.id);
    const entry = Number.isInteger(pinId) ? serverPlexPins.get(pinId) : undefined;
    const pinCookie = readPinCookie(req, SERVER_PLEX_PIN_COOKIE);
    if (!entry || entry.ownerId !== (req.user?.id ?? null) || !pinCookie || !pinHashEqual(hashPinNonce(pinCookie), entry.nonceHash)) {
      return reply.code(403).send({ error: 'Plex sign-in session expired or did not start in this browser. Try connecting again.' });
    }
    const token = await checkPin(pinId, { clientId: await clientId(), fetch: fetchImpl });
    if (!token) return { done: false };
    serverPlexPins.delete(pinId);
    appendPinCookie(reply, `${SERVER_PLEX_PIN_COOKIE}=; Path=/api/plex/pin; HttpOnly; SameSite=Lax; Max-Age=0${securePinCookie(req) ? '; Secure' : ''}`);
    await setAccountToken(db, token);
    const [user, servers] = await Promise.all([plexUser(token, { fetch: fetchImpl }), plexResources(token, { fetch: fetchImpl })]);
    return { done: true, user: { username: user.username, email: user.email, thumb: user.thumb }, servers: servers.map((s) => ({ name: s.name, machineId: s.clientIdentifier, owned: s.owned, connections: s.connections.map((c) => ({ uri: c.uri, local: c.local, relay: c.relay })) })) };
  });

  /** Admin: lists Plex servers using the already-saved owner Plex token (avoids a redundant second OAuth login). */
  app.get('/api/plex/servers', async (req, reply) => {
    if (req.user && !req.user.roles.includes('admin')) return reply.code(403).send({ error: 'Only admins can list Plex servers' });
    const token = await accountToken(db);
    if (!token) return { connected: false, user: null, servers: [] };
    try {
      const [user, servers] = await Promise.all([plexUser(token, { fetch: fetchImpl }), plexResources(token, { fetch: fetchImpl })]);
      return {
        connected: true,
        user: { username: user.username, email: user.email, thumb: user.thumb },
        servers: servers.map((s) => ({
          name: s.name,
          machineId: s.clientIdentifier,
          owned: s.owned,
          connections: s.connections.map((c) => ({ uri: c.uri, local: c.local, relay: c.relay })),
        })),
      };
    } catch (err) {
      app.log.warn(err, 'Failed to load Plex servers');
      return { connected: false, user: null, servers: [], error: 'Could not load Plex servers.' };
    }
  });

  // Where a title can be played: in Muse's own player when Muse has a file for it, and a link into each media server's
  // own app for a title that server has. The person's preferred player comes first.
  const machineIds = new Map<string, string>();
  const TARGETS = ['muse', 'plex', 'jellyfin', 'emby'] as const;
  const playTargetOf = async (userId: string | undefined) => (userId ? await getSetting<typeof TARGETS[number]>(db, `playTarget:${userId}`) : undefined) ?? 'muse';
  app.get<{ Params: { id: string } }>('/api/works/:id/play', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => {
    const { rows } = await db.query<ServerRow & { key: string }>(
      `select m.id, m.kind, m.name, m.settings, e.value as key from external_id e join media_server m on m.id::text = e.namespace
       where e.work_id = $1 and e.provider = m.kind order by m.name`, [req.params.id]);
    const links: { server: string; kind: string; url: string }[] = [];
    // Muse itself: `url` is the web app's player route; other Muse clients go by `kind` and play the title natively.
    if ((await playTarget(db, req.user, req.params.id))?.file) links.push({ server: 'Muse', kind: 'muse', url: `#/play/${req.params.id}` });
    for (const r of rows) {
      let mid: string | undefined;
      if (r.kind === 'plex') {
        mid = machineIds.get(r.id);
        if (!mid) mid = r.settings.machineId ?? await withPlex(db, r, fetchImpl, (p) => p.identity()).then((i) => i.machineIdentifier, () => undefined);
        if (!mid) continue; // server unreachable: no link rather than a broken one
        machineIds.set(r.id, mid);
      }
      const url = playUrlFor(r, r.key, mid);
      if (url) links.push({ server: r.name, kind: r.kind, url });
    }
    const first = await playTargetOf(req.user?.id);
    return links.sort((a, b) => Number(b.kind === first) - Number(a.kind === first)); // stable: the rest keep their order
  });

  /** Which player this person's Play button opens first, where a title can be played in more than one. */
  app.get('/api/me/play-target', async (req) => ({ target: await playTargetOf(req.user?.id) }));
  app.put<{ Body: { target: typeof TARGETS[number] } }>('/api/me/play-target', {
    schema: { body: { type: 'object', required: ['target'], additionalProperties: false, properties: { target: { enum: [...TARGETS] } } } },
  }, async (req, reply) => {
    if (!req.user) return reply.code(401).send({ error: 'Sign in first' });
    await setSetting(db, `playTarget:${req.user.id}`, req.body.target);
    return { target: req.body.target };
  });

  // With how many of its films and shows aren't in the library yet (so the app can offer to add them).
  app.get('/api/media-servers', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view media servers' });
    return (await db.query<ServerRow & { unmatched: { movie: number; show: number } }>(
      `select m.id, m.kind, m.name, m.settings, jsonb_build_object(
         'movie', count(i.key) filter (where i.type = 'movie'), 'show', count(i.key) filter (where i.type = 'show')) as unmatched
       from media_server m left join media_item i on i.server_id = m.id and i.match = 'unmatched' and i.type <> 'episode'
       group by m.id order by m.name`)).rows.map((r) => ({ ...r, settings: redact(r.settings) }));
  });

  app.post<{ Body: { kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string; settings: ServerRow['settings'] } }>('/api/media-servers', {
    schema: { body: { type: 'object', required: ['kind', 'name', 'settings'], additionalProperties: false, properties: { kind: { enum: ['plex', 'jellyfin', 'emby', 'subsonic'] }, name: { type: 'string', minLength: 1 }, settings: { type: 'object', properties: { url: { type: 'string', pattern: '^https?://' }, machineId: { type: 'string' } } } } } },
  }, async (req, reply) => {
    const settings = { ...req.body.settings };
    if (req.body.kind === 'plex' && !settings.token) settings.token = await accountToken(db);
    // Plex picked from the account: keep every address and use the best one that answers now.
    if (req.body.kind === 'plex' && settings.machineId) {
      const res = settings.token ? (await plexResources(settings.token, { fetch: fetchImpl })).find((r) => r.clientIdentifier === settings.machineId) : undefined;
      if (!res) return reply.code(400).send({ error: 'That server isn’t on your Plex account any more. Connect Plex again.' });
      settings.connections = res.connections.map((c) => c.uri);
      settings.token = res.accessToken ?? settings.token;
      const url = await findPlexConnection(settings.connections, settings.token!, { machineId: settings.machineId, fetch: fetchImpl });
      if (!url) return reply.code(400).send({ error: `MUSE couldn’t reach ${req.body.name} at any of its ${settings.connections.length} addresses. Check it’s running, or enter its address yourself.` });
      settings.url = url;
    }
    if (!settings.url) return reply.code(400).send({ error: 'Enter the server’s address' });
    const row = { id: '', kind: req.body.kind, name: req.body.name, settings };
    try {
      if (row.kind === 'plex') await (connect(row, fetchImpl) as PlexServer).identity();
      else if (row.kind === 'subsonic') await (connect(row, fetchImpl) as SubsonicServer).ping();
      else await (connect(row, fetchImpl) as JellyfinServer).system();
    } catch (err) {
      return reply.code(400).send({ error: explainFailure(err, req.body.kind, req.body.name) });
    }
    const { rows: [saved] } = await db.query(`insert into media_server (kind, name, settings) values ($1, $2, $3) returning id, kind, name`, [row.kind, row.name, sealFields(settings)]);
    await enqueue(db, 'media-sync', {}, { dedupeKey: 'media-sync' });
    return reply.code(201).send(saved);
  });

  /** The server's library folders, the folder mappings, and suggested mappings for MUSE folders it can't see. */
  app.get<{ Params: { id: string } }>('/api/media-servers/:id/folders', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view media server folders' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    const roots = (await db.query<{ path: string }>(`select path from root_folder order by path`)).rows.map((r) => r.path);
    const plexLibKind = (t?: string): 'movie' | 'series' | 'music' | null =>
      t === 'movie' ? 'movie' : t === 'show' ? 'series' : t === 'artist' ? 'music' : null;
    const jfLibKind = (t?: string): 'movie' | 'series' | 'music' | null => {
      const low = (t ?? '').toLowerCase();
      return low === 'movies' ? 'movie' : low === 'tvshows' ? 'series' : low === 'music' ? 'music' : null;
    };
    const libraries = row.kind === 'plex'
      ? (await withPlex(db, row, fetchImpl, (p) => p.sections())).map((s) => ({ name: s.title, kind: plexLibKind(s.type), locations: s.locations }))
      : row.kind === 'subsonic'
        ? (await (connect(row, fetchImpl) as SubsonicServer).musicFolders()).map((f) => ({ name: f.name, kind: 'music' as const, locations: [] as string[] }))
        : (await (connect(row, fetchImpl) as JellyfinServer).libraries()).map((l) => ({ name: l.name, kind: jfLibKind(l.collectionType), locations: l.locations }));
    const locations = libraries.flatMap((l) => l.locations);
    const maps = row.settings.folders ?? [];
    return {
      libraries, mappings: maps, suggestions: suggestMappings(roots, locations, maps),
      roots: roots.map((r) => ({ path: r, seenAs: toServerPath(r, maps), covered: !locations.length || Boolean(folderFor(toServerPath(r, maps), locations)) })),
    };
  });
  app.put<{ Params: { id: string }; Body: FolderMapping[] }>('/api/media-servers/:id/folders', {
    schema: { params: uuidParam, body: { type: 'array', maxItems: 50, items: { type: 'object', required: ['from', 'to'], additionalProperties: false, properties: { from: { type: 'string', minLength: 1 }, to: { type: 'string', minLength: 1 } } } } },
  }, async (req, reply) => {
    const normalized = req.body.map((m) => ({ from: m.from.trim(), to: m.to.trim() }));
    const invalid = normalized.find((m) => !isAbsoluteCrossPlatform(m.from) || !m.to);
    if (invalid) return reply.code(400).send({ error: `Mapping source must be an absolute path: ${invalid.from || '(empty)'}` });
    const r = await db.query(`update media_server set settings = settings || jsonb_build_object('folders', $2::jsonb) where id = $1`, [req.params.id, JSON.stringify(normalized)]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Media server not found' });
  });

  /** Titles on the server that aren't matched to the library (or were ignored), for matching by hand. */
  app.get<{ Params: { id: string }; Querystring: { ignored?: string } }>('/api/media-servers/:id/unmatched', { schema: { params: uuidParam } }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view unmatched server items' });
    return (await db.query(
      `select key, type, title, year, parent_title as "parentTitle", files[1] as file, match from media_item
       where server_id = $1 and type not in ('episode', 'track') and match = $2 order by title limit 500`,
      [req.params.id, req.query.ignored === '1' ? 'ignored' : 'unmatched'],
    )).rows;
  });
  /** `{ workId }` matches a title by hand (its episodes/tracks follow), `{ ignore: true }` hides it, `{}` undoes either. */
  app.post<{ Params: { id: string; key: string }; Body: { workId?: string; ignore?: boolean } }>('/api/media-servers/:id/items/:key', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 } } }, body: { type: 'object', additionalProperties: false, properties: { workId: { type: 'string', format: 'uuid' }, ignore: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const { rows: [item] } = await db.query<{ type: string; kind: ServerRow['kind']; name: string; settings: ServerRow['settings'] }>(
      `select i.type, m.kind, m.name, m.settings from media_item i join media_server m on m.id = i.server_id where i.server_id = $1 and i.key = $2`, [req.params.id, req.params.key]);
    if (!item) return reply.code(404).send({ error: 'That item isn’t on the server any more' });
    const { workId, ignore } = req.body;
    const expectedKind = item.type === 'movie' ? 'movie' : item.type === 'show' ? 'series' : item.type;
    if (workId) {
      const { rows: [w] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [workId]);
      if (!w || w.kind !== expectedKind) return reply.code(400).send({ error: `Pick a ${expectedKind === 'series' ? 'show' : expectedKind} from the library` });
      await linkServerItem(db, { id: req.params.id, kind: item.kind }, req.params.key, workId);
      if (item.type === 'movie' || item.type === 'show') await confirmAvailableRequests(db, { id: req.params.id, kind: item.kind, name: item.name, settings: item.settings }, req.params.key, workId);
    }
    await db.query(`update media_item set work_id = $3, match = $4 where server_id = $1 and key = $2`,
      [req.params.id, req.params.key, workId ?? null, workId ? 'manual' : ignore ? 'ignored' : 'unmatched']);
    if (item.type === 'show') await matchEpisodes(db, req.params.id, req.params.key);
    if (item.type === 'album') await matchTracks(db, req.params.id, req.params.key);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/media-servers/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from media_server where id = $1`, [req.params.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Media server not found' });
    const id = req.params.id;
    await Promise.all([
      resolve(db, `ms-down:${id}`),
      resolve(db, `ms-health:${id}`),
      resolve(db, `ms-config:${id}`),
      resolve(db, `ms-unmatched:${id}`),
      resolve(db, `ms-paths:${id}`),
      resolve(db, `ms-sync:${id}`),
    ]).catch(() => undefined);
    return reply.code(204).send();
  });

  app.post<{ Body: { importMissing?: boolean } }>('/api/media-servers/sync', async (req, reply) => {
    const importMissing = Boolean(req.body?.importMissing);
    // Its own key: a plain sync already queued would otherwise swallow the request to add titles.
    await enqueue(db, 'media-sync', { importMissing }, { dedupeKey: importMissing ? 'media-import' : 'media-sync' });
    return reply.code(202).send({ queued: true });
  });

  /** URL to paste into Plex (Settings → Webhooks) or the Jellyfin webhook plugin. */
  app.get('/api/webhooks/url', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view the webhook URL' });
    return { path: `/api/webhooks/media?secret=${await webhookSecret()}` };
  });

  // Plex posts multipart/form-data; keep the raw body for the parser.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.post<{ Querystring: { secret?: string } }>('/api/webhooks/media', async (req, reply) => {
    const expected = Buffer.from(await webhookSecret());
    const given = Buffer.from(req.query.secret ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply.code(401).send({ error: 'Bad webhook secret' });
    const body = req.body as Buffer | Record<string, unknown> | null | undefined;
    if (!body || (!Buffer.isBuffer(body) && typeof body !== 'object')) {
      return reply.code(400).send({ error: 'Invalid webhook payload' });
    }
    let sourceKind: 'plex' | 'jellyfin' | 'emby' = 'plex';
    let event: MediaServerEvent;
    if (Buffer.isBuffer(body)) {
      event = parsePlexWebhook(body);
    } else if ('NotificationType' in body) {
      sourceKind = 'jellyfin';
      event = parseJellyfinWebhook(body);
    } else if ('Event' in body && typeof body.Event === 'string') {
      sourceKind = 'emby';
      event = parseEmbyWebhook(body);
    } else {
      event = parsePlexWebhook(body);
    }
    await applyWebhook(db, event, sourceKind);
    return reply.code(204).send();
  });
}
