import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { basename, dirname } from 'node:path';
import {
  checkPin, createPin, findPlexConnection, HttpError, JellyfinServer, parseJellyfinWebhook, parsePlexWebhook, plexResources, plexUser, PlexServer,
  type Alias as MsAlias, type Fetch, type MediaServerEvent,
} from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, setSetting } from './jobs.ts';
import { upsertWork, workForAliases, type Alias } from './library.ts';

/** "MUSE sees /mnt/media/movies, the media server sees /data/movies." */
export type FolderMapping = { from: string; to: string };
type ServerRow = {
  id: string; kind: 'plex' | 'jellyfin' | 'emby'; name: string;
  settings: { url: string; token?: string; apiKey?: string; username?: string; password?: string; machineId?: string; connections?: string[]; folders?: FolderMapping[] };
};

export const SECRET_KEYS = /token|password|apikey|api_key|secret/i;
/** Settings as the browser sees them: secrets replaced by a flag. */
export const redact = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).map(([k, v]) => (SECRET_KEYS.test(k) && v ? [k, { set: true }] : [k, v])));

export function connect(row: ServerRow, fetchImpl?: Fetch) {
  const s = row.settings;
  if (row.kind === 'plex') return new PlexServer({ url: s.url, token: s.token ?? '', product: 'MUSE', fetch: fetchImpl });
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
    const account = await getSetting<string>(db, 'plex.token');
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
    .filter((a) => ['tmdb', 'tvdb', 'imdb'].includes(a.provider) && !('season' in a))
    .map((a) => ({ provider: a.provider, namespace: a.provider === 'tmdb' && a.namespace === 'series' ? 'tv' : a.namespace, value: String(a.value) }));

const KIND: Record<string, string> = { movie: 'movie', show: 'series', series: 'series', Movie: 'movie', Series: 'series' };

/** Matches every movie and show on the media servers to library works; optionally adds the ones MUSE doesn't have yet. */
export async function syncMediaServers(db: pg.Pool, opts: { importMissing?: boolean; fetch?: Fetch } = {}) {
  const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server`);
  for (const row of rows) {
    let matched = 0, added = 0, unmatched = 0;
    const items: { key: string; type: string; title: string; year?: number; aliases: MsAlias[]; files: string[]; viewCount: number; lastViewedAt?: number }[] = [];
    if (row.kind === 'plex') {
      items.push(...await withPlex(db, row, opts.fetch, async (plex) => {
        const got: typeof items = [];
        for (const section of await plex.sections()) {
          if (section.type !== 'movie' && section.type !== 'show') continue;
          for await (const i of plex.allItems(section.key, { type: section.type })) got.push({ key: i.ratingKey, type: section.type, title: i.title, year: i.year, aliases: i.aliases, files: i.files, viewCount: i.viewCount, lastViewedAt: i.lastViewedAt });
        }
        return got;
      }));
    } else {
      const jf = connect(row, opts.fetch) as JellyfinServer;
      for (let start = 0; ; start += 500) {
        const page = await jf.items({ includeItemTypes: ['Movie', 'Series'], startIndex: start, limit: 500 });
        for (const i of page.items) items.push({ key: i.id, type: i.type, title: i.name, year: i.year, aliases: i.aliases, files: i.path ? [i.path] : [], viewCount: i.playCount ?? 0, lastViewedAt: i.lastPlayedAt ? Date.parse(i.lastPlayedAt) / 1000 : undefined });
        if (page.items.length < 500) break;
      }
    }
    for (const i of items) {
      const kind = KIND[i.type];
      const aliases = normalizeAliases(i.aliases);
      if (!kind || !aliases.length) {
        unmatched++;
        continue;
      }
      let workId = await workForAliases(db, aliases);
      if (!workId && opts.importMissing) {
        const path = kind === 'movie' && i.files[0] ? dirname(i.files[0]) : null;
        const w = await upsertWork(db, { kind, title: i.title, year: i.year, aliases, path });
        await enqueue(db, 'refresh-metadata', { workId: w.id }, { dedupeKey: `refresh-metadata:${w.id}` });
        workId = w.id;
        added++;
      }
      if (!workId) continue;
      matched++;
      await db.query(
        `insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4) on conflict (provider, namespace, value) do update set work_id = excluded.work_id, last_seen = now()`,
        [row.kind, row.id, i.key, workId],
      );
      await db.query(`update work set metadata = metadata || jsonb_build_object('watch', $2::jsonb) where id = $1`, [workId, { viewCount: i.viewCount, lastViewedAt: i.lastViewedAt ?? null }]);
    }
    if (unmatched) {
      await raise(db, {
        kind: 'media-server-unmatched', tone: 'info', title: `${unmatched} items on ${row.name} have no IMDb, TMDB or TVDB match`,
        detail: `Fix the match in ${row.kind === 'plex' ? 'Plex' : 'your media server'} (Fix Match), then sync again.`,
        actions: [{ label: 'Sync again', action: 'media-sync' }, { label: 'Ignore', action: 'dismiss' }], dedupeKey: `ms-unmatched:${row.id}`,
      });
    }
    await logActivity(db, { kind: 'media-sync', message: `Synced ${row.name}: ${matched} matched${added ? `, ${added} added to the library` : ''}${unmatched ? `, ${unmatched} without IDs` : ''}`, data: { serverId: row.id, matched, added, unmatched } });
  }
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
          if (missed.length) for (const s of sections.filter((x) => x.type === 'movie' || x.type === 'show')) await plex.refreshPath(s.key);
          return missed;
        });
        if (missed.length) {
          await raise(db, {
            kind: 'media-server-paths', tone: 'info', title: `${row.name} has no library folder for ${missed[0]}${missed.length > 1 ? ` and ${missed.length - 1} more` : ''}`,
            detail: 'MUSE scanned every library on it instead, which is slower. If Plex sees your files under a different path, add a folder mapping in Settings → Plex and Jellyfin.',
            actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-paths:${row.id}`,
          });
        }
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
  if (e.event === 'library.new') await enqueue(db, 'media-sync', {}, { dedupeKey: 'media-sync', runAfter: new Date(Date.now() + 60_000) });
  if (e.event === 'media.scrobble') {
    const workId = await workForAliases(db, normalizeAliases(e.guids));
    if (workId) await db.query(`update work set metadata = metadata || jsonb_build_object('watch', jsonb_build_object('viewCount', coalesce((metadata->'watch'->>'viewCount')::int, 0) + 1, 'lastViewedAt', extract(epoch from now())::bigint)) where id = $1`, [workId]);
  }
}

export function mediaServerRoutes(app: FastifyInstance, { db, fetch: fetchImpl }: { db: pg.Pool; fetch?: Fetch }) {
  const clientId = async () => {
    let id = await getSetting<string>(db, 'plex.clientId');
    if (!id) await setSetting(db, 'plex.clientId', (id = randomUUID()));
    return id;
  };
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
    await setSetting(db, 'plex.token', token);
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
      } else {
        const base = r.settings.url.replace(/\/+$/, '');
        links.push({ server: r.name, kind: r.kind, url: r.kind === 'emby' ? `${base}/web/index.html#!/item?id=${r.key}` : `${base}/web/#/details?id=${r.key}` });
      }
    }
    return links;
  });

  app.get('/api/media-servers', async () => (await db.query<ServerRow>(`select id, kind, name, settings from media_server order by name`)).rows.map((r) => ({ ...r, settings: redact(r.settings) })));

  app.post<{ Body: { kind: 'plex' | 'jellyfin' | 'emby'; name: string; settings: ServerRow['settings'] } }>('/api/media-servers', {
    schema: { body: { type: 'object', required: ['kind', 'name', 'settings'], additionalProperties: false, properties: { kind: { enum: ['plex', 'jellyfin', 'emby'] }, name: { type: 'string', minLength: 1 }, settings: { type: 'object', properties: { url: { type: 'string', pattern: '^https?://' }, machineId: { type: 'string' } } } } } },
  }, async (req, reply) => {
    const settings = { ...req.body.settings };
    if (req.body.kind === 'plex' && !settings.token) settings.token = await getSetting<string>(db, 'plex.token');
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
      else await (connect(row, fetchImpl) as JellyfinServer).system();
    } catch (err) {
      return reply.code(400).send({ error: `Couldn’t connect to ${req.body.name}: ${(err as Error).message.replace(/X-Plex-Token=[^&\s]+/g, '').slice(0, 160)}` });
    }
    const { rows: [saved] } = await db.query(`insert into media_server (kind, name, settings) values ($1, $2, $3) returning id, kind, name`, [row.kind, row.name, settings]);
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
      : [];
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

  app.delete<{ Params: { id: string } }>('/api/media-servers/:id', async (req, reply) => {
    const r = await db.query(`delete from media_server where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Media server not found' });
  });

  app.post<{ Body: { importMissing?: boolean } }>('/api/media-servers/sync', async (req, reply) => {
    await enqueue(db, 'media-sync', { importMissing: Boolean(req.body?.importMissing) }, { dedupeKey: 'media-sync' });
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
