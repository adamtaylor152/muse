import { randomBytes, timingSafeEqual } from 'node:crypto';
import { basename, dirname } from 'node:path';
import {
  checkPin, createPin, findPlexConnection, HttpError, JellyfinServer, parseJellyfinWebhook, parsePlexWebhook, plexResources, plexUser, PlexServer, SubsonicServer,
  type Alias as MsAlias, type Fetch, type MediaServerEvent, type PlexItem,
} from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, resolve, setSetting } from './jobs.ts';
import { notifyHook } from './acquire.ts';
import { accountToken, plexClientId, setAccountToken } from './identity.ts';
import { SECRET_KEYS, sealFields } from './secrets.ts';
import { upsertWork, workForAliases, type Alias } from './library.ts';
import { pokeActivity } from './plays.ts';

/** "MUSE sees /mnt/media/movies, the media server sees /data/movies." */
export type FolderMapping = { from: string; to: string };
export type ServerRow = {
  id: string; kind: 'plex' | 'jellyfin' | 'emby' | 'subsonic'; name: string;
  settings: { url: string; token?: string; apiKey?: string; username?: string; password?: string; machineId?: string; connections?: string[]; folders?: FolderMapping[] };
};

export { SECRET_KEYS } from './secrets.ts';
/** Settings as the browser sees them: secrets replaced by a flag. */
export const redact = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).map(([k, v]) => (SECRET_KEYS.test(k) && v ? [k, { set: true }] : [k, v])));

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
  const m = maps.filter((x) => path === trim(x.from) || path.startsWith(`${trim(x.from)}/`)).sort((a, b) => b.from.length - a.from.length)[0];
  if (!m) return path;
  const out = trim(m.to) + path.slice(trim(m.from).length);
  return m.to.includes('\\') ? out.replace(/\//g, '\\') : out;
}

/** A media server path as MUSE sees it: toServerPath backwards. Unmapped paths come back as they are. */
export function fromServerPath(path: string, maps: FolderMapping[] = []) {
  const trim = (p: string) => p.replace(/[\\/]+$/, '');
  const m = maps.filter((x) => path === trim(x.to) || path.startsWith(`${trim(x.to)}/`) || path.startsWith(`${trim(x.to)}\\`)).sort((a, b) => b.to.length - a.to.length)[0];
  return m ? trim(m.from) + path.slice(trim(m.to).length).replace(/\\/g, '/') : path;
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
    .filter((a) => ['tmdb', 'tvdb', 'imdb', 'musicbrainz'].includes(a.provider) && !('season' in a))
    .map((a) => ({ provider: a.provider, namespace: a.provider === 'tmdb' && a.namespace === 'series' ? 'tv' : a.namespace, value: String(a.value) }));

type SyncItem = {
  key: string; section: string; type: 'movie' | 'show' | 'episode' | 'artist' | 'album' | 'track'; parentKey?: string; parentTitle?: string;
  title: string; year?: number; season?: number; episode?: number;
  durationMs?: number; aliases: MsAlias[]; files: string[]; viewCount: number; lastViewedAt?: number; addedAt?: number;
};
const JF_TYPE: Record<string, 'movie' | 'show'> = { Movie: 'movie', Series: 'show' };

/** Episodes follow their show: same work, and the library episode with the same season and episode number. */
export async function matchEpisodes(db: pg.Pool, serverId: string, showKey?: string) {
  await db.query(
    `update media_item e set work_id = s.work_id,
       unit_id = (select u.id from unit u where u.work_id = s.work_id and u.kind = 'episode'
                  and (u.numbering->'aired'->>'season')::int = e.season and (u.numbering->'aired'->>'episode')::int = e.episode limit 1)
     from media_item s
     where e.server_id = $1 and e.type = 'episode' and s.server_id = e.server_id and s.key = e.parent_key and ($2::text is null or e.parent_key = $2)`,
    [serverId, showKey ?? null],
  );
  await db.query(`update media_item set match = case when unit_id is null then 'unmatched' else 'matched' end where server_id = $1 and type = 'episode' and ($2::text is null or parent_key = $2)`, [serverId, showKey ?? null]);
}

/** Tracks follow their album: same album work, and the library track with the same disc/track number (or title). */
export async function matchTracks(db: pg.Pool, serverId: string, albumKey?: string) {
  await db.query(
    `update media_item t set work_id = a.work_id,
       unit_id = (select u.id from unit u where u.work_id = a.work_id and u.kind = 'track'
                  and (coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, (u.numbering->'track'->>'number')::int) = t.episode or lower(u.title) = lower(t.title))
                  order by (coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, (u.numbering->'track'->>'number')::int) = t.episode) desc limit 1)
     from media_item a
     where t.server_id = $1 and t.type = 'track' and a.server_id = t.server_id and a.key = t.parent_key and ($2::text is null or t.parent_key = $2)`,
    [serverId, albumKey ?? null],
  );
  await db.query(`update media_item set match = case when work_id is null then 'unmatched' else 'matched' end where server_id = $1 and type = 'track' and ($2::text is null or parent_key = $2)`, [serverId, albumKey ?? null]);
}

/** Direct "Play on Plex" / "Play on Jellyfin" URL for a server item. */
export function playUrlFor(row: Pick<ServerRow, 'kind' | 'settings'>, key: string, machineId?: string): string | undefined {
  if (row.kind === 'plex') {
    const mid = machineId ?? row.settings.machineId;
    if (!mid) return undefined;
    return `https://app.plex.tv/desktop/#!/server/${mid}/details?key=${encodeURIComponent(`/library/metadata/${key}`)}`;
  }
  const base = row.settings.url.replace(/\/+$/, '');
  return row.kind === 'emby' ? `${base}/web/index.html#!/item?id=${key}` : `${base}/web/#/details?id=${key}`;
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
    const { rows: [r] } = await db.query<{ id: string }>(
      `select id from work where kind = 'album' and lower(title) = lower($1)
       and ($2::text is null or lower(coalesce(metadata->>'artistName', '')) = lower($2)) limit 1`,
      [item.title, item.parentTitle ?? null],
    );
    return r?.id;
  }
  return undefined;
}

/**
 * Copies every movie, show, episode, artist, album and track on the media servers into media_item and matches them to
 * the library by IDs (or name for music); optionally adds missing titles. Items without a match are kept so they can
 * be matched by hand. `quick` skips Plex libraries that haven't changed since the last sync.
 */
export async function syncMediaServers(db: pg.Pool, opts: { importMissing?: boolean; quick?: boolean; fetch?: Fetch } = {}) {
  const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server`);
  for (const row of rows) {
    if (opts.quick && row.kind !== 'plex') continue; // only Plex says which libraries changed
    const started = (await db.query<{ now: Date }>(`select now()`)).rows[0]!.now;
    const items: SyncItem[] = [];
    const synced: string[] = [];
    let sectionState: Record<string, number> = {};
    let machineId = row.settings.machineId;
    if (row.kind === 'plex') {
      const seen = (await getSetting<Record<string, number>>(db, `media.sections:${row.id}`)) ?? {};
      // Not push(...got): a big library has more episodes than a call can take arguments.
      for (const it of await withPlex(db, row, opts.fetch, async (plex) => {
        if (!machineId) machineId = await plex.identity().then((i) => i.machineIdentifier, () => undefined);
        const got: SyncItem[] = [];
        synced.length = 0;
        sectionState = {};
        for (const section of await plex.sections()) {
          if (section.type !== 'movie' && section.type !== 'show' && section.type !== 'artist') continue;
          if (section.updatedAt) sectionState[section.key] = section.updatedAt;
          if (opts.quick && section.updatedAt && seen[section.key] === section.updatedAt) continue;
          synced.push(section.key);
          const base = (i: PlexItem) => ({ key: i.ratingKey, section: section.key, title: i.title, year: i.year, durationMs: i.duration, aliases: i.aliases, files: i.files, viewCount: i.viewCount, lastViewedAt: i.lastViewedAt, addedAt: i.addedAt });
          for await (const i of plex.allItems(section.key, { type: section.type })) got.push({ ...base(i), type: section.type });
          if (section.type === 'show') {
            for await (const i of plex.allItems(section.key, { type: 'episode' })) if (i.type === 'episode') got.push({ ...base(i), type: 'episode', parentKey: i.grandparentRatingKey, parentTitle: i.grandparentTitle, season: i.parentIndex, episode: i.index });
          } else if (section.type === 'artist') {
            for await (const i of plex.allItems(section.key, { type: 'album' })) if (i.type === 'album') got.push({ ...base(i), type: 'album', parentKey: i.parentRatingKey, parentTitle: i.parentTitle });
            for await (const i of plex.allItems(section.key, { type: 'track' })) if (i.type === 'track') got.push({ ...base(i), type: 'track', parentKey: i.parentRatingKey, parentTitle: i.parentTitle, season: i.parentIndex, episode: i.index });
          }
        }
        return got;
      })) items.push(it);
    } else if (row.kind === 'subsonic') {
      const sub = connect(row, opts.fetch) as SubsonicServer;
      synced.push('all');
      const songs = await sub.librarySongs(250);
      const seenArtists = new Set<string>();
      const seenAlbums = new Set<string>();
      for (const s of songs) {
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
    } else {
      const jf = connect(row, opts.fetch) as JellyfinServer;
      synced.push('all');
      for (let start = 0; ; start += 500) {
        const page = await jf.items({ includeItemTypes: ['Movie', 'Series'], startIndex: start, limit: 500 });
        for (const i of page.items) {
          const type = JF_TYPE[i.type];
          if (type) items.push({ key: i.id, section: 'all', type, title: i.name, year: i.year, aliases: i.aliases, files: i.path ? [i.path] : [], viewCount: i.playCount ?? 0, lastViewedAt: i.lastPlayedAt ? Date.parse(i.lastPlayedAt) / 1000 : undefined, addedAt: i.addedAt ? Date.parse(i.addedAt) / 1000 : undefined });
        }
        if (page.items.length < 500) break;
      }
    }
    if (opts.quick && !synced.length) continue;

    // Copy what the server has; a match someone made by hand (or an ignore) survives. One row per key.
    const unique = [...new Map(items.map((i) => [i.key, i])).values()];
    for (let i = 0; i < unique.length; i += 500) {
      await db.query(
        `insert into media_item (server_id, key, section_key, type, parent_key, parent_title, title, year, season, episode, duration_ms, guids, files, added_at, seen_at)
         select $1, x.key, x.section, x.type, x."parentKey", x."parentTitle", x.title, x.year, x.season, x.episode, x."durationMs", coalesce(x.aliases, '[]'),
                array(select jsonb_array_elements_text(coalesce(x.files, '[]'))), to_timestamp(x."addedAt"), now()
         from jsonb_to_recordset($2::jsonb) as x(key text, section text, type text, "parentKey" text, "parentTitle" text, title text, year int, season int, episode int, "durationMs" int, aliases jsonb, files jsonb, "addedAt" bigint)
         on conflict (server_id, key) do update set section_key = excluded.section_key, type = excluded.type, parent_key = excluded.parent_key, parent_title = excluded.parent_title, title = excluded.title,
           year = excluded.year, season = excluded.season, episode = excluded.episode, duration_ms = excluded.duration_ms, guids = excluded.guids, files = excluded.files,
           added_at = excluded.added_at, seen_at = now()`,
        [row.id, JSON.stringify(unique.slice(i, i + 500))],
      );
    }
    const kept = new Set((await db.query<{ key: string }>(`select key from media_item where server_id = $1 and match in ('manual', 'ignored')`, [row.id])).rows.map((r) => r.key));

    let matched = 0, added = 0;
    for (const i of items) {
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
        await enqueue(db, 'refresh-metadata', { workId: w.id }, { dedupeKey: `refresh-metadata:${w.id}` });
        workId = w.id;
        added++;
      }
      await db.query(`update media_item set work_id = $3, match = $4 where server_id = $1 and key = $2`, [row.id, i.key, workId ?? null, workId ? 'matched' : 'unmatched']);
      if (!workId) continue;
      matched++;
      await linkServerItem(db, row, i.key, workId);
      await db.query(`update work set metadata = metadata || jsonb_build_object('watch', $2::jsonb) where id = $1`, [workId, { viewCount: i.viewCount, lastViewedAt: i.lastViewedAt ?? null }]);
      if (!isMusic) await confirmAvailableRequests(db, row, i.key, workId, machineId);
    }
    await matchEpisodes(db, row.id);
    await matchTracks(db, row.id);
    // Gone from the server (only in the libraries read this time).
    await db.query(`delete from media_item where server_id = $1 and section_key = any ($2) and seen_at < $3`, [row.id, synced, started]);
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
      await logActivity(db, { kind: 'media-sync', message: `Synced ${row.name}: ${matched} matched${added ? `, ${added} added to the library` : ''}${unmatched ? `, ${unmatched} not matched` : ''}`, data: { serverId: row.id, matched, added, unmatched, items: items.length } });
    }
  }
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
            kind: 'media-server-paths', tone: 'info', title: `${row.name} has no library folder for ${missed[0]}${missed.length > 1 ? ` and ${missed.length - 1} more` : ''}`,
            detail: 'MUSE scanned every library on it instead, which is slower. If Plex sees your files under a different path, add a folder mapping in Settings → Plex and Jellyfin.',
            actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-paths:${row.id}`,
          });
        }
      } else if (row.kind === 'subsonic') {
        await (connect(row, fetchImpl) as SubsonicServer).startScan();
      } else await (connect(row, fetchImpl) as JellyfinServer).refreshPaths(mapped);
    } catch (err) {
      await raise(db, { kind: 'media-server-down', title: `Couldn’t reach ${row.name}`, detail: (err as Error).message.replace(/X-Plex-Token=[^&\s]+/g, ''), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-down:${row.id}` });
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

async function applyWebhook(db: pg.Pool, e: MediaServerEvent | null) {
  if (!e) return;
  if (e.event === 'library.new') await enqueue(db, 'media-sync-quick', {}, { dedupeKey: 'media-sync-quick', runAfter: new Date(Date.now() + 60_000) });
  if (['media.play', 'media.pause', 'media.resume', 'media.stop', 'media.scrobble'].includes(e.event)) pokeActivity();
  if (e.event === 'media.scrobble') {
    const workId = await workForAliases(db, normalizeAliases(e.guids));
    if (workId) await db.query(`update work set metadata = metadata || jsonb_build_object('watch', jsonb_build_object('viewCount', coalesce((metadata->'watch'->>'viewCount')::int, 0) + 1, 'lastViewedAt', extract(epoch from now())::bigint)) where id = $1`, [workId]);
  }
}

export function mediaServerRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  const clientId = () => plexClientId(db);
  const webhookSecret = async () => {
    let s = await getSetting<string>(db, 'webhook.secret');
    if (!s) await setSetting(db, 'webhook.secret', (s = randomBytes(18).toString('base64url')));
    return s;
  };

  // Plex sign-in: the browser opens authUrl, then polls the pin until Plex hands over a token (kept server-side).
  app.post('/api/plex/pin', async () => {
    const pin = await createPin({ clientId: await clientId(), product: 'MUSE', fetch: fetchImpl });
    return { id: pin.id, authUrl: pin.authUrl };
  });

  app.get<{ Params: { id: string } }>('/api/plex/pin/:id', async (req) => {
    const token = await checkPin(Number(req.params.id), { clientId: await clientId(), fetch: fetchImpl });
    if (!token) return { done: false };
    await setAccountToken(db, token);
    const [user, servers] = await Promise.all([plexUser(token, { fetch: fetchImpl }), plexResources(token, { fetch: fetchImpl })]);
    return { done: true, user: { username: user.username, email: user.email, thumb: user.thumb }, servers: servers.map((s) => ({ name: s.name, machineId: s.clientIdentifier, owned: s.owned, connections: s.connections.map((c) => ({ uri: c.uri, local: c.local, relay: c.relay })) })) };
  });

  // "Play on Plex" / "Play on Jellyfin": a link into each server's own app for a title it has.
  const machineIds = new Map<string, string>();
  app.get<{ Params: { id: string } }>('/api/works/:id/play', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => {
    const { rows } = await db.query<ServerRow & { key: string }>(
      `select m.id, m.kind, m.name, m.settings, e.value as key from external_id e join media_server m on m.id::text = e.namespace
       where e.work_id = $1 and e.provider = m.kind order by m.name`, [req.params.id]);
    const links: { server: string; kind: string; url: string }[] = [];
    for (const r of rows) {
      if (r.kind === 'plex') {
        let mid = machineIds.get(r.id);
        if (!mid) mid = r.settings.machineId ?? await withPlex(db, r, fetchImpl, (p) => p.identity()).then((i) => i.machineIdentifier, () => undefined);
        if (!mid) continue; // server unreachable: no link rather than a broken one
        machineIds.set(r.id, mid);
        links.push({ server: r.name, kind: r.kind, url: `https://app.plex.tv/desktop/#!/server/${mid}/details?key=${encodeURIComponent(`/library/metadata/${r.key}`)}` });
      } else if (r.kind === 'subsonic') {
        const base = r.settings.url.replace(/\/+$/, '');
        const cleanKey = r.key.replace(/^(artist|album):/, '');
        const path = r.key.startsWith('artist:') ? `/app/#/artist/${cleanKey}/show` : r.key.startsWith('album:') ? `/app/#/album/${cleanKey}/show` : `/app/#/song`;
        links.push({ server: r.name, kind: r.kind, url: `${base}${path}` });
      } else {
        const base = r.settings.url.replace(/\/+$/, '');
        links.push({ server: r.name, kind: r.kind, url: r.kind === 'emby' ? `${base}/web/index.html#!/item?id=${r.key}` : `${base}/web/#/details?id=${r.key}` });
      }
    }
    return links;
  });

  // With how many of its films and shows aren't in the library yet (so the app can offer to add them).
  app.get('/api/media-servers', async () => (await db.query<ServerRow & { unmatched: { movie: number; show: number } }>(
    `select m.id, m.kind, m.name, m.settings, jsonb_build_object(
       'movie', count(i.key) filter (where i.type = 'movie'), 'show', count(i.key) filter (where i.type = 'show')) as unmatched
     from media_server m left join media_item i on i.server_id = m.id and i.match = 'unmatched' and i.type <> 'episode'
     group by m.id order by m.name`)).rows.map((r) => ({ ...r, settings: redact(r.settings) })));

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
      return reply.code(400).send({ error: `Couldn’t connect to ${req.body.name}: ${(err as Error).message.replace(/X-Plex-Token=[^&\s]+/g, '').slice(0, 160)}` });
    }
    const { rows: [saved] } = await db.query(`insert into media_server (kind, name, settings) values ($1, $2, $3) returning id, kind, name`, [row.kind, row.name, sealFields(settings)]);
    await enqueue(db, 'media-sync', {}, { dedupeKey: 'media-sync' });
    return reply.code(201).send(saved);
  });

  /** The server's library folders, the folder mappings, and suggested mappings for MUSE folders it can't see. */
  app.get<{ Params: { id: string } }>('/api/media-servers/:id/folders', async (req, reply) => {
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    const roots = (await db.query<{ path: string }>(`select path from root_folder order by path`)).rows.map((r) => r.path);
    const libraries = row.kind === 'plex'
      ? (await withPlex(db, row, fetchImpl, (p) => p.sections())).map((s) => ({ name: s.title, locations: s.locations }))
      : row.kind === 'subsonic'
        ? (await (connect(row, fetchImpl) as SubsonicServer).musicFolders()).map((f) => ({ name: f.name, locations: [] as string[] }))
        : (await (connect(row, fetchImpl) as JellyfinServer).libraries()).map((l) => ({ name: l.name, locations: l.locations }));
    const locations = libraries.flatMap((l) => l.locations);
    const maps = row.settings.folders ?? [];
    return {
      libraries, mappings: maps, suggestions: suggestMappings(roots, locations, maps),
      roots: roots.map((r) => ({ path: r, seenAs: toServerPath(r, maps), covered: !locations.length || Boolean(folderFor(toServerPath(r, maps), locations)) })),
    };
  });
  app.put<{ Params: { id: string }; Body: FolderMapping[] }>('/api/media-servers/:id/folders', {
    schema: { body: { type: 'array', maxItems: 50, items: { type: 'object', required: ['from', 'to'], additionalProperties: false, properties: { from: { type: 'string', minLength: 1, pattern: '^/' }, to: { type: 'string', minLength: 1 } } } } },
  }, async (req, reply) => {
    const r = await db.query(`update media_server set settings = settings || jsonb_build_object('folders', $2::jsonb) where id = $1`, [req.params.id, JSON.stringify(req.body)]);
    return r.rowCount ? { ok: true } : reply.code(404).send({ error: 'Media server not found' });
  });

  /** Titles on the server that aren't matched to the library (or were ignored), for matching by hand. */
  app.get<{ Params: { id: string }; Querystring: { ignored?: string } }>('/api/media-servers/:id/unmatched', async (req) => (await db.query(
    `select key, type, title, year, parent_title as "parentTitle", files[1] as file, match from media_item
     where server_id = $1 and type not in ('episode', 'track') and match = $2 order by title limit 500`,
    [req.params.id, req.query.ignored === '1' ? 'ignored' : 'unmatched'],
  )).rows);
  /** `{ workId }` matches a title by hand (its episodes/tracks follow), `{ ignore: true }` hides it, `{}` undoes either. */
  app.post<{ Params: { id: string; key: string }; Body: { workId?: string; ignore?: boolean } }>('/api/media-servers/:id/items/:key', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { workId: { type: 'string', format: 'uuid' }, ignore: { type: 'boolean' } } } },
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

  app.delete<{ Params: { id: string } }>('/api/media-servers/:id', async (req, reply) => {
    const r = await db.query(`delete from media_server where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Media server not found' });
  });

  app.post<{ Body: { importMissing?: boolean } }>('/api/media-servers/sync', async (req, reply) => {
    const importMissing = Boolean(req.body?.importMissing);
    // Its own key: a plain sync already queued would otherwise swallow the request to add titles.
    await enqueue(db, 'media-sync', { importMissing }, { dedupeKey: importMissing ? 'media-import' : 'media-sync' });
    return reply.code(202).send({ queued: true });
  });

  /** URL to paste into Plex (Settings → Webhooks) or the Jellyfin webhook plugin. */
  app.get('/api/webhooks/url', async () => ({ path: `/api/webhooks/media?secret=${await webhookSecret()}` }));

  // Plex posts multipart/form-data; keep the raw body for the parser.
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  app.post<{ Querystring: { secret?: string } }>('/api/webhooks/media', async (req, reply) => {
    const expected = Buffer.from(await webhookSecret());
    const given = Buffer.from(req.query.secret ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reply.code(401).send({ error: 'Bad webhook secret' });
    const body = req.body as Buffer | Record<string, unknown>;
    const event = Buffer.isBuffer(body) ? parsePlexWebhook(body) : 'NotificationType' in body ? parseJellyfinWebhook(body) : parsePlexWebhook(body);
    await applyWebhook(db, event);
    return reply.code(204).send();
  });
}
