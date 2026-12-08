import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname } from 'node:path';
import {
  checkPin, createPin, JellyfinServer, parseJellyfinWebhook, parsePlexWebhook, plexResources, plexUser, PlexServer,
  type Alias as MsAlias, type Fetch, type MediaServerEvent,
} from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { enqueue, getSetting, logActivity, raise, setSetting } from './jobs.ts';
import { upsertWork, workForAliases, type Alias } from './library.ts';

type ServerRow = { id: string; kind: 'plex' | 'jellyfin' | 'emby'; name: string; settings: { url: string; token?: string; apiKey?: string; username?: string; password?: string } };

export const SECRET_KEYS = /token|password|apikey|api_key|secret/i;
/** Settings as the browser sees them: secrets replaced by a flag. */
export const redact = (s: Record<string, unknown>) => Object.fromEntries(Object.entries(s).map(([k, v]) => (SECRET_KEYS.test(k) && v ? [k, { set: true }] : [k, v])));

export function connect(row: ServerRow, fetchImpl?: Fetch) {
  const s = row.settings;
  if (row.kind === 'plex') return new PlexServer({ url: s.url, token: s.token ?? '', product: 'MUSE', fetch: fetchImpl });
  return new JellyfinServer({ url: s.url, flavor: row.kind, ...(s.apiKey ? { apiKey: s.apiKey } : { username: s.username ?? '', password: s.password ?? '' }), fetch: fetchImpl } as ConstructorParameters<typeof JellyfinServer>[0]);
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
      const plex = connect(row, opts.fetch) as PlexServer;
      for (const section of await plex.sections()) {
        if (section.type !== 'movie' && section.type !== 'show') continue;
        for await (const i of plex.allItems(section.key, { type: section.type })) items.push({ key: i.ratingKey, type: section.type, title: i.title, year: i.year, aliases: i.aliases, files: i.files, viewCount: i.viewCount, lastViewedAt: i.lastViewedAt });
      }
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

/** Asks every media server to rescan just the folders that changed. */
export async function refreshMediaServers(db: pg.Pool, paths: string[], fetchImpl?: Fetch) {
  const { rows } = await db.query<ServerRow>(`select id, kind, name, settings from media_server`);
  for (const row of rows) {
    try {
      if (row.kind === 'plex') {
        const plex = connect(row, fetchImpl) as PlexServer;
        const sections = await plex.sections();
        for (const p of paths) {
          const s = sections.find((x) => x.locations.some((l) => p === l || p.startsWith(l.endsWith('/') ? l : `${l}/`)));
          if (s) await plex.refreshPath(s.key, p);
        }
      } else await (connect(row, fetchImpl) as JellyfinServer).refreshPaths(paths);
    } catch (err) {
      await raise(db, { kind: 'media-server-down', title: `Couldn’t reach ${row.name}`, detail: (err as Error).message.replace(/X-Plex-Token=[^&\s]+/g, ''), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `ms-down:${row.id}` });
    }
  }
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
    return { done: true, user: { username: user.username, email: user.email, thumb: user.thumb }, servers: servers.map((s) => ({ name: s.name, connections: s.connections.map((c) => ({ uri: c.uri, local: c.local })) })) };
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
        if (!mid) mid = await (connect(r, fetchImpl) as PlexServer).identity().then((i) => i.machineIdentifier).catch(() => undefined);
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
    schema: { body: { type: 'object', required: ['kind', 'name', 'settings'], additionalProperties: false, properties: { kind: { enum: ['plex', 'jellyfin', 'emby'] }, name: { type: 'string', minLength: 1 }, settings: { type: 'object', required: ['url'], properties: { url: { type: 'string', pattern: '^https?://' } } } } } },
  }, async (req, reply) => {
    const settings = { ...req.body.settings };
    if (req.body.kind === 'plex' && !settings.token) settings.token = await getSetting<string>(db, 'plex.token');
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
