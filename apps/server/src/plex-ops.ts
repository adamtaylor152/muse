// Media server operations: real stream inspection & SRT subtitles, artwork/metadata curation, and server health/bandwidth/maintenance (Plex, Jellyfin & Emby).
import { randomBytes } from 'node:crypto';
import { cachedJson } from '@muse/cache';
import { HttpError, plexSetWebhooks, plexWebhooks, type Fetch, type JellyfinServer, type PlexMediaInfo, type PlexType } from '@muse/mediaserver';
import { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { accountToken } from './identity.ts';
import { enqueue, getSetting, logActivity } from './jobs.ts';
import { removeDeletedPlexItems } from './plays.ts';
import type { MetadataKeys } from './routes-acquire.ts';
import { connect, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { openSubtitlesKey, type SubtitleCandidate } from './subtitles.ts';

export type { SubtitleCandidate };

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const BANDWIDTH_WINDOW_SEC: Record<number, number> = {
  1: 365 * 86_400,
  2: 30 * 86_400,
  3: 7 * 86_400,
  4: 86_400,
  5: 6 * 3_600,
  6: 3_600,
};

export type MediaHealthWarning = {
  code: 'burn_in_subs' | 'missing_subtitles' | 'unavailable' | 'unanalyzed';
  severity: 'warn' | 'bad';
  message: string;
};

/** Inspects a PlexMediaInfo payload for transcode traps and missing-file / missing-subtitle issues. */
export function diagnoseMediaInfo(info: PlexMediaInfo): MediaHealthWarning[] {
  const out: MediaHealthWarning[] = [];
  if (info.unavailable) {
    out.push({ code: 'unavailable', severity: 'bad', message: 'Plex reports this file is unavailable or missing on disk.' });
    return out;
  }
  const missingParts = info.media.filter((p) => !p.accessible || !p.exists);
  if (info.hasMissingParts || missingParts.length > 0) {
    out.push({
      code: 'unavailable',
      severity: 'warn',
      message: missingParts.length > 0
        ? `Plex reports ${missingParts.length} of ${info.media.length} media parts are unavailable or missing on disk (another version remains playable).`
        : 'Plex reports one or more media parts are unavailable or missing on disk.',
    });
  }
  if (!info.analyzed) {
    out.push({ code: 'unanalyzed', severity: 'warn', message: 'Plex hasn’t analyzed this file yet — run Analyze so codecs and markers are known.' });
    return out;
  }
  for (const part of info.media) {
    const is4k = /4k|2160/i.test(part.videoResolution ?? '');
    const subs = part.streams.filter((s) => s.streamType === 'subtitle');
    const audio = part.streams.filter((s) => s.streamType === 'audio');
    const hasCleanTextSub = subs.some((s) => !s.burnRisk && (!s.languageCode || /^(eng|en)$/i.test(s.languageCode)));
    const burnSubs = subs.filter((s) => s.burnRisk);
    if (is4k && burnSubs.length > 0 && !hasCleanTextSub && !out.some((w) => w.code === 'burn_in_subs')) {
      out.push({
        code: 'burn_in_subs',
        severity: 'warn',
        message: `4K file only has image/ASS subtitles (${[...new Set(burnSubs.map((s) => s.codec?.toUpperCase()))].join(', ')}) — enabling them forces a 4K video burn-in transcode. Grab an SRT copy to direct play.`,
      });
    }
    const nonEnglishAudio = audio.length > 0 && audio.every((a) => a.languageCode && !/^(eng|en|und)$/i.test(a.languageCode));
    const hasEnglishSub = subs.some((s) => /^(eng|en)$/i.test(s.languageCode ?? ''));
    if (nonEnglishAudio && !hasEnglishSub && !out.some((w) => w.code === 'missing_subtitles')) {
      out.push({
        code: 'missing_subtitles',
        severity: 'warn',
        message: `Audio is ${audio[0]!.language ?? audio[0]!.languageCode} with no English subtitle track.`,
      });
    }
  }
  return out;
}

async function mediaItemsForWork(db: pg.Pool, workId: string, kinds: ('plex' | 'jellyfin' | 'emby')[] = ['plex', 'jellyfin', 'emby']) {
  return (await db.query<ServerRow & { key: string; sectionKey: string; itemType: string }>(
    `select m.id, m.kind, m.name, m.settings, mi.key, mi.section_key as "sectionKey", mi.type as "itemType"
     from media_item mi join media_server m on m.id = mi.server_id
     where mi.work_id = $1 and m.kind = any ($2::text[]) and mi.type in ('movie', 'show', 'album')
     order by m.name`,
    [workId, kinds],
  )).rows;
}

export function plexOpsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  const fetchImpl = f ?? fetch;

  // ---------- 2. Real Stream Inspector, Subtitles & Media Server Actions ----------

  /** Reads live analyzed stream tracks (HDR, audio, subtitles) and health diagnostics from Plex, Jellyfin, or Emby for a work. */
  app.get<{ Params: { id: string } }>('/api/works/:id/media-info', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect media server info' });
    const items = await mediaItemsForWork(db, req.params.id);
    const servers = [];
    for (const row of items) {
      try {
        const info = row.kind === 'plex'
          ? await withPlex(db, row, f, (p) => p.mediaInfo(row.key))
          : await (connect(row, f) as JellyfinServer).mediaInfo(row.key);
        if (!info) continue;
        servers.push({
          serverId: row.id,
          serverName: row.name,
          serverKind: row.kind,
          key: row.key,
          sectionKey: info.librarySectionID ?? row.sectionKey,
          itemType: row.itemType,
          info,
          warnings: diagnoseMediaInfo(info),
        });
      } catch (err) {
        servers.push({
          serverId: row.id,
          serverName: row.name,
          serverKind: row.kind,
          key: row.key,
          sectionKey: row.sectionKey,
          itemType: row.itemType,
          error: (err as Error).message.slice(0, 140),
          warnings: [],
        });
      }
    }
    return { servers, subtitlesConfigured: Boolean(await openSubtitlesKey(db)) };
  });

  /** Admin: run Analyze or Refresh Metadata on a single title on Plex, Jellyfin, or Emby. */
  app.post<{ Params: { id: string }; Body: { serverId: string; key: string; action: 'analyze' | 'refresh' } }>('/api/works/:id/plex-action', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key', 'action'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, action: { enum: ['analyze', 'refresh'] } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run media server actions' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    try {
      if (row.kind === 'plex') {
        await withPlex(db, row, f, (p) => (req.body.action === 'analyze' ? p.analyze(req.body.key) : p.refreshMetadata(req.body.key)));
      } else {
        await (connect(row, f) as JellyfinServer).refreshItem(req.body.key);
      }
    } catch (e) {
      if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
      throw e;
    }
    await logActivity(db, { kind: 'plex-action', workId: req.params.id, message: `Requested ${req.body.action === 'analyze' ? 'analysis' : 'metadata refresh'} on ${row.name}` });
    return { ok: true };
  });

  // ---------- 3. Artwork & Metadata Curation ----------

  /** Available posters & backdrops from TMDB + Plex, plus current Plex sort title / edition. */
  app.get<{ Params: { id: string } }>('/api/works/:id/plex-artwork', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view Plex artwork' });
    const { rows: [src] } = await db.query<{ namespace: string | null; tmdbId: string | null; payload: Record<string, any> | null }>(
      `select x.namespace, x.value as "tmdbId", s.payload from work w
       left join external_id x on x.work_id = w.id and x.provider = 'tmdb' and x.status = 'current'
       left join source_record s on s.provider = 'tmdb' and s.namespace = x.namespace and s.value = x.value
       where w.id = $1`,
      [req.params.id],
    );
    const tmdbPosters: { url: string; preview: string; source: 'tmdb' }[] = [];
    const tmdbArts: { url: string; preview: string; source: 'tmdb' }[] = [];
    const seenP = new Set<string>();
    const seenA = new Set<string>();
    const addPoster = (p?: string | null) => {
      if (!p || seenP.has(p)) return;
      seenP.add(p);
      tmdbPosters.push({ url: `https://image.tmdb.org/t/p/original${p}`, preview: `https://image.tmdb.org/t/p/w342${p}`, source: 'tmdb' });
    };
    const addArt = (p?: string | null) => {
      if (!p || seenA.has(p)) return;
      seenA.add(p);
      tmdbArts.push({ url: `https://image.tmdb.org/t/p/original${p}`, preview: `https://image.tmdb.org/t/p/w780${p}`, source: 'tmdb' });
    };
    addPoster(src?.payload?.poster_path);
    addArt(src?.payload?.backdrop_path);
    let imageLists: { posters?: { file_path?: string }[]; backdrops?: { file_path?: string }[] } | undefined = src?.payload?.images;
    if (!imageLists?.posters?.length && !imageLists?.backdrops?.length && src?.tmdbId) {
      const kind = src.namespace === 'series' || src.namespace === 'tv' ? 'tv' : 'movie';
      const { rows: [cached] } = await db.query<{ body: Record<string, any> }>(
        `select body from api_cache
         where (key like $1 or key like $2 or key like $3)
           and (body ? 'images' or body ? 'posters' or body ? 'backdrops')
         order by fetched_at desc limit 1`,
        [`title:/${kind}/${src.tmdbId}?%`, `tmdb:/${kind}/${src.tmdbId}?%`, `tmdb:/${kind}/${src.tmdbId}/images?%`],
      );
      if (cached?.body) {
        imageLists = cached.body.images ?? cached.body;
      } else {
        const tmdbKey = (await getSetting<MetadataKeys>(db, 'metadataKeys'))?.tmdb || process.env.TMDB_API_KEY;
        if (tmdbKey) {
          imageLists = await cachedJson<{ posters?: { file_path?: string }[]; backdrops?: { file_path?: string }[] }>(
            db,
            `/${kind}/${src.tmdbId}/images`,
            { include_image_language: 'en,null' },
            () => new Tmdb({ apiKey: tmdbKey, fetch: fetchImpl }).get(`/${kind}/${src.tmdbId}/images`, { include_image_language: 'en,null' }),
          ).catch(() => undefined);
        }
      }
    }
    for (const p of imageLists?.posters ?? []) addPoster(p.file_path);
    for (const b of imageLists?.backdrops ?? []) addArt(b.file_path);

    const items = await mediaItemsForWork(db, req.params.id, ['plex', 'jellyfin', 'emby']);
    const servers = [];
    for (const row of items) {
      try {
        if (row.kind === 'jellyfin' || row.kind === 'emby') {
          const jf = connect(row, f) as JellyfinServer;
          const [info, posters, arts] = await Promise.all([
            jf.mediaInfo(row.key),
            jf.remoteImages(row.key, 'Primary').catch(() => []),
            jf.remoteImages(row.key, 'Backdrop').catch(() => []),
          ]);
          servers.push({
            serverId: row.id,
            serverName: row.name,
            serverKind: row.kind,
            key: row.key,
            sectionKey: row.sectionKey,
            itemType: row.itemType,
            titleSort: info?.titleSort ?? '',
            editionTitle: '',
            summary: info?.summary ?? '',
            posters: posters.slice(0, 12),
            arts: arts.slice(0, 12),
          });
          continue;
        }
        const [info, posters, arts] = await withPlex(db, row, f, (p) => Promise.all([
          p.mediaInfo(row.key),
          p.posters(row.key).catch(() => []),
          p.arts(row.key).catch(() => []),
        ]));
        servers.push({
          serverId: row.id,
          serverName: row.name,
          serverKind: row.kind,
          key: row.key,
          sectionKey: info?.librarySectionID ?? row.sectionKey,
          itemType: row.itemType,
          titleSort: info?.titleSort ?? '',
          editionTitle: info?.editionTitle ?? '',
          summary: info?.summary ?? '',
          posters: posters.slice(0, 12),
          arts: arts.slice(0, 12),
        });
      } catch { /* unreachable server omitted */ }
    }
    return { tmdb: { posters: tmdbPosters.slice(0, 12), arts: tmdbArts.slice(0, 12) }, servers };
  });

  /** Admin: push a poster or backdrop URL to Plex, Jellyfin, or Emby and lock it. */
  app.post<{ Params: { id: string }; Body: { serverId: string; key: string; kind: 'poster' | 'art'; url: string } }>('/api/works/:id/plex-artwork', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key', 'kind', 'url'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, kind: { enum: ['poster', 'art'] }, url: { type: 'string', pattern: '^https?://' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update server artwork' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      await jf.setRemoteImage(req.body.key, req.body.kind === 'poster' ? 'Primary' : 'Backdrop', req.body.url);
    } else {
      await withPlex(db, row, f, (p) => (req.body.kind === 'poster' ? p.setPoster(req.body.key, req.body.url) : p.setArt(req.body.key, req.body.url)));
    }
    await logActivity(db, { kind: 'plex-artwork', workId: req.params.id, message: `Updated ${req.body.kind === 'poster' ? 'poster' : 'backdrop'} on ${row.name}` });
    return { ok: true };
  });

  /** Admin: edit and lock sort title, edition title, or summary on Plex, Jellyfin, or Emby. */
  app.patch<{ Params: { id: string }; Body: { serverId: string; key: string; titleSort?: string; editionTitle?: string; summary?: string } }>('/api/works/:id/plex-metadata', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, titleSort: { type: 'string', maxLength: 200 }, editionTitle: { type: 'string', maxLength: 120 }, summary: { type: 'string', maxLength: 4000 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit server metadata' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      await jf.updateMetadata(req.body.key, { sortName: req.body.titleSort, overview: req.body.summary });
      await logActivity(db, { kind: 'plex-metadata', workId: req.params.id, message: `Updated metadata on ${row.name}` });
      return { ok: true };
    }
    const { rows: [mi] } = await db.query<{ section_key: string; type: string }>(`select section_key, type from media_item where server_id = $1 and key = $2`, [row.id, req.body.key]);
    const type: PlexType = mi?.type === 'show' ? 'show' : mi?.type === 'album' ? 'album' : 'movie';
    const sectionKey = mi?.section_key ?? (await withPlex(db, row, f, (p) => p.mediaInfo(req.body.key)))?.librarySectionID;
    if (!sectionKey) return reply.code(400).send({ error: 'Could not determine Plex library section for this item' });
    await withPlex(db, row, f, (p) => p.updateMetadata(sectionKey, req.body.key, type, {
      titleSort: req.body.titleSort,
      editionTitle: req.body.editionTitle,
      summary: req.body.summary,
    }));
    await logActivity(db, { kind: 'plex-metadata', workId: req.params.id, message: `Updated Plex metadata on ${row.name}` });
    return { ok: true };
  });

  /** Admin: push custom artwork onto any Plex, Jellyfin, or Emby collection/BoxSet. */
  app.post<{ Params: { serverId: string; key: string }; Body: { kind: 'poster' | 'art'; url: string } }>('/api/collections/:serverId/:key/artwork', {
    schema: {
      params: { type: 'object', properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 } } },
      body: { type: 'object', required: ['kind', 'url'], additionalProperties: false, properties: { kind: { enum: ['poster', 'art'] }, url: { type: 'string', pattern: '^https?://' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update collection artwork' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [req.params.serverId]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      await jf.setRemoteImage(req.params.key, req.body.kind === 'poster' ? 'Primary' : 'Backdrop', req.body.url);
    } else {
      await withPlex(db, row, f, (p) => (req.body.kind === 'poster' ? p.setPoster(req.params.key, req.body.url) : p.setArt(req.params.key, req.body.url)));
    }
    await logActivity(db, { kind: 'plex-artwork', message: `Updated collection ${req.body.kind} on ${row.name}` });
    return { ok: true };
  });

  // ---------- 4. Media Server Health, Bandwidth History & Maintenance Ops ----------

  /** Admin: live server version, update availability, CPU/RAM (Plex) or scheduled tasks (Jellyfin/Emby), bandwidth, and unavailable files. */
  app.get<{ Params: { id: string } }>('/api/media-servers/:id/health', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view server health' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });

    if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      const [health, libs] = await Promise.all([
        jf.systemHealth(),
        jf.libraries().catch(() => []),
      ]);
      return {
        serverId: row.id,
        kind: row.kind,
        name: row.name,
        version: health.version,
        operatingSystem: health.operatingSystem,
        hasPendingRestart: health.hasPendingRestart,
        update: { updateAvailable: health.hasUpdateAvailable },
        cpu: null,
        memory: null,
        resources: [],
        bandwidth: { lanBytes: 0, wanBytes: 0 },
        unavailable: [],
        tasks: health.tasks,
        sections: libs.map((l) => ({ key: l.id, title: l.name, type: l.collectionType ?? 'library' })),
      };
    }

    if (row.kind !== 'plex') return reply.code(400).send({ error: 'Unsupported media server kind' });

    return withPlex(db, row, f, async (plex) => {
      const bwSince = Math.floor(Date.now() / 1000) - 86_400;
      const [id, update, resources, bandwidth, sections, activities] = await Promise.all([
        plex.identity(),
        plex.checkUpdate().catch(() => ({ updateAvailable: false })),
        plex.resources(6).catch(() => []),
        plex.bandwidth(4, { since: bwSince }).catch(() => []),
        plex.sections().catch(() => []),
        plex.activities().catch(() => []),
      ]);
      const unavailable: { ratingKey: string; title: string; sectionKey: string; sectionTitle: string; file?: string }[] = [];
      for (const s of sections.filter((x) => x.type === 'movie' || x.type === 'show')) {
        const remaining = 50 - unavailable.length;
        if (remaining <= 0) break;
        const missing = await plex.unavailableItems(s.key, s.type, { limit: remaining }).catch(() => []);
        for (const it of missing) {
          unavailable.push({ ratingKey: it.ratingKey, title: it.title, sectionKey: s.key, sectionTitle: s.title, file: it.files[0] });
        }
      }
      const recentBw = bandwidth.filter((b) => b.at >= bwSince);
      const lanBytes = recentBw.filter((b) => b.lan).reduce((n, b) => n + b.bytes, 0);
      const wanBytes = recentBw.filter((b) => !b.lan).reduce((n, b) => n + b.bytes, 0);
      const latestRes = resources.at(-1);
      return {
        serverId: row.id,
        kind: row.kind,
        name: row.name,
        version: id.version,
        update,
        cpu: latestRes ? { host: latestRes.hostCpuUtilization, process: latestRes.processCpuUtilization } : null,
        memory: latestRes ? { host: latestRes.hostMemoryUtilization, process: latestRes.processMemoryUtilization } : null,
        resources: resources.slice(-30),
        bandwidth: { lanBytes, wanBytes },
        unavailable: unavailable.slice(0, 50),
        activities,
        sections: sections.map((s) => ({ key: s.key, title: s.title, type: s.type })),
      };
    });
  });

  /** Aggregated LAN vs WAN bandwidth buckets across connected Plex servers (for Stats). */
  app.get<{ Querystring: { timespan?: number; since?: number; windowSeconds?: number } }>('/api/stats/bandwidth', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          timespan: { type: 'integer', minimum: 1, maximum: 6 },
          since: { type: 'integer', minimum: 0 },
          windowSeconds: { type: 'integer', minimum: 60, maximum: 365 * 86_400 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view server bandwidth' });
    const timespan = req.query.timespan ?? 4;
    const since = req.query.since ?? (Math.floor(Date.now() / 1000) - (req.query.windowSeconds ?? BANDWIDTH_WINDOW_SEC[timespan] ?? 86_400));
    const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind = 'plex' order by name`);
    const byBucket = new Map<number, { at: number; lanBytes: number; wanBytes: number }>();
    let totalLan = 0, totalWan = 0;
    for (const row of servers) {
      const samples = await withPlex(db, row, f, (p) => p.bandwidth(timespan, { since })).catch(() => []);
      for (const s of samples) {
        if (s.at < since) continue;
        const cur = byBucket.get(s.at) ?? { at: s.at, lanBytes: 0, wanBytes: 0 };
        if (s.lan) { cur.lanBytes += s.bytes; totalLan += s.bytes; } else { cur.wanBytes += s.bytes; totalWan += s.bytes; }
        byBucket.set(s.at, cur);
      }
    }
    const series = [...byBucket.values()].sort((a, b) => a.at - b.at);
    return { timespan, since, totalLan, totalWan, series };
  });

  /** Admin: run maintenance actions on Plex (Empty Trash, Clean Bundles, Optimize DB) or Jellyfin/Emby (Scan Library, Clean Cache, Run Task). */
  app.post<{ Params: { id: string }; Body: { action: 'empty-trash' | 'clean-bundles' | 'optimize-db' | 'scan-library' | 'clean-cache'; sectionKey?: string; taskId?: string } }>('/api/media-servers/:id/maintenance', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['action'], additionalProperties: false, properties: { action: { enum: ['empty-trash', 'clean-bundles', 'optimize-db', 'scan-library', 'clean-cache'] }, sectionKey: { type: 'string', maxLength: 32 }, taskId: { type: 'string', maxLength: 80 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run maintenance' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind in ('plex', 'jellyfin', 'emby')`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });

    if (row.kind === 'jellyfin' || row.kind === 'emby') {
      const jf = connect(row, f) as JellyfinServer;
      let label: string;
      if (req.body.taskId) {
        await jf.runTask(req.body.taskId);
        label = `Started scheduled task on ${row.name}`;
      } else if (req.body.action === 'clean-cache' || req.body.action === 'clean-bundles') {
        const health = await jf.systemHealth();
        const task = health.tasks.find((t) => /cache|transcode/i.test(t.key ?? t.name));
        if (task) {
          await jf.runTask(task.id);
          label = `Started “${task.name}” on ${row.name}`;
        } else {
          await jf.refreshLibrary();
          label = `Started library scan on ${row.name}`;
        }
      } else {
        await jf.refreshLibrary();
        label = `Started library scan on ${row.name}`;
      }
      await logActivity(db, { kind: 'plex-maintenance', message: label, data: { serverId: row.id, action: req.body.action } });
      return { ok: true, message: label };
    }

    const label = await withPlex(db, row, f, async (plex) => {
      if (req.body.action === 'empty-trash') {
        const sections = req.body.sectionKey ? [{ key: req.body.sectionKey }] : await plex.sections();
        for (const s of sections) await plex.emptyTrash(s.key);
        return req.body.sectionKey ? `Emptied trash for library ${req.body.sectionKey} on ${row.name}` : `Emptied trash across ${sections.length} libraries on ${row.name}`;
      }
      if (req.body.action === 'clean-bundles' || req.body.action === 'clean-cache') {
        await plex.cleanBundles();
        return `Started cleaning unused bundles on ${row.name}`;
      }
      if (req.body.action === 'scan-library') {
        const sections = req.body.sectionKey ? [{ key: req.body.sectionKey }] : await plex.sections();
        for (const s of sections) await plex.refreshPath(s.key);
        return `Started library scan on ${row.name}`;
      }
      await plex.optimizeDatabase();
      return `Started optimizing Plex database on ${row.name}`;
    });
    await logActivity(db, { kind: 'plex-maintenance', message: label, data: { serverId: row.id, action: req.body.action } });
    return { ok: true, message: label };
  });

  // ---------- 5. Plex Fix Match & Duplicate Audit ----------

  const itemParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, key: { type: 'string', pattern: '^\\d{1,20}$' } } } as const;

  /** Admin: search Plex's metadata agent for match candidates for an unmatched or mis-matched item. */
  app.get<{ Params: { id: string; key: string }; Querystring: { title?: string; year?: number; agent?: string; language?: string } }>(
    '/api/media-servers/:id/items/:key/matches',
    {
      schema: {
        params: itemParams,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', maxLength: 200 },
            year: { type: 'integer', minimum: 1850, maximum: 2200 },
            agent: { type: 'string', maxLength: 120 },
            language: { type: 'string', maxLength: 20 },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can search Plex matches' });
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
      if (!row) return reply.code(404).send({ error: 'Plex server not found' });
      try {
        const candidates = await withPlex(db, row, f, (p) => p.matches(req.params.key, req.query));
        return { candidates };
      } catch (e) {
        if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
        throw e;
      }
    },
  );

  /** Admin: apply a chosen metadata match GUID to a Plex item and trigger a forced delta sync. */
  app.post<{ Params: { id: string; key: string }; Body: { guid: string; name?: string } }>(
    '/api/media-servers/:id/items/:key/fix-match',
    {
      schema: {
        params: itemParams,
        body: {
          type: 'object',
          required: ['guid'],
          additionalProperties: false,
          properties: { guid: { type: 'string', minLength: 1, maxLength: 300 }, name: { type: 'string', maxLength: 200 } },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can fix Plex matches' });
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
      if (!row) return reply.code(404).send({ error: 'Plex server not found' });
      try {
        await withPlex(db, row, f, (p) => p.fixMatch(req.params.key, req.body.guid, req.body.name));
      } catch (e) {
        if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
        throw e;
      }
      await enqueue(db, 'media-sync-quick', { serverId: row.id, forceDelta: true }, { dedupeKey: `media-sync-force:${row.id}`, runAfter: new Date(Date.now() + 10_000) });
      await logActivity(db, { kind: 'plex-fix-match', message: `Fixed match on ${row.name}${req.body.name ? ` (${req.body.name})` : ''}`, data: { serverId: row.id, key: req.params.key, guid: req.body.guid } });
      return { ok: true };
    },
  );

  /** Admin: list duplicate/multi-version items on a Plex server (movies and episodes). */
  app.get<{ Params: { id: string }; Querystring: { sectionKey?: string } }>(
    '/api/media-servers/:id/duplicates',
    {
      schema: {
        params: uuidParam,
        querystring: { type: 'object', additionalProperties: false, properties: { sectionKey: { type: 'string', maxLength: 32 } } },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can inspect duplicates' });
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
      if (!row) return reply.code(404).send({ error: 'Plex server not found' });
      try {
        const duplicates = await withPlex(db, row, f, async (plex) => {
          const allSections = await plex.sections();
          const targets = req.query.sectionKey
            ? allSections.filter((s) => s.key === req.query.sectionKey)
            : allSections.filter((s) => s.type === 'movie' || s.type === 'show');
          const out: {
            ratingKey: string;
            type: string;
            title: string;
            showTitle?: string;
            year?: number;
            season?: number;
            episode?: number;
            sectionKey: string;
            sectionTitle: string;
            files: string[];
          }[] = [];
          for (const s of targets) {
            const remaining = 200 - out.length;
            if (remaining <= 0) break;
            const queryType: PlexType = s.type === 'show' ? 'episode' : s.type === 'artist' ? 'track' : 'movie';
            const items = await plex.duplicates(s.key, queryType, { limit: remaining });
            for (const it of items) {
              out.push({
                ratingKey: it.ratingKey,
                type: it.type,
                title: it.title,
                ...(it.grandparentTitle ? { showTitle: it.grandparentTitle } : {}),
                ...(it.year !== undefined ? { year: it.year } : {}),
                ...(it.parentIndex !== undefined ? { season: it.parentIndex } : {}),
                ...(it.index !== undefined ? { episode: it.index } : {}),
                sectionKey: s.key,
                sectionTitle: s.title,
                files: it.files,
              });
            }
          }
          return out;
        });
        return { serverId: row.id, serverName: row.name, duplicates };
      } catch (e) {
        if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
        throw e;
      }
    },
  );

  /** Admin: split a merged multi-file Plex item into separate entries. */
  app.post<{ Params: { id: string; key: string } }>(
    '/api/media-servers/:id/items/:key/split',
    { schema: { params: itemParams } },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can split Plex items' });
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
      if (!row) return reply.code(404).send({ error: 'Plex server not found' });
      try {
        await withPlex(db, row, f, (p) => p.splitItem(req.params.key));
      } catch (e) {
        if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
        throw e;
      }
      await enqueue(db, 'media-sync-quick', { serverId: row.id, forceDelta: true }, { dedupeKey: `media-sync-force:${row.id}`, runAfter: new Date(Date.now() + 10_000) });
      await logActivity(db, { kind: 'plex-split', message: `Split merged item ${req.params.key} on ${row.name}`, data: { serverId: row.id, key: req.params.key } });
      return { ok: true };
    },
  );

  /** Admin: merge one or more Plex items into `key`. */
  app.post<{ Params: { id: string; key: string }; Body: { ids: string[] } }>(
    '/api/media-servers/:id/items/:key/merge',
    {
      schema: {
        params: itemParams,
        body: {
          type: 'object',
          required: ['ids'],
          additionalProperties: false,
          properties: { ids: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', pattern: '^\\d{1,20}$' } } },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can merge Plex items' });
      const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
      if (!row) return reply.code(404).send({ error: 'Plex server not found' });
      const ids = [...new Set(req.body.ids.filter((id) => id !== req.params.key))];
      if (!ids.length) return reply.code(400).send({ error: 'Provide at least one other item ID to merge.' });
      try {
        await withPlex(db, row, f, (p) => p.mergeItems(req.params.key, ids));
      } catch (e) {
        if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `${row.name} refused: ${e.message}` });
        throw e;
      }
      await removeDeletedPlexItems(db, row.id, ids);
      await enqueue(db, 'media-sync-quick', { serverId: row.id, forceDelta: true }, { dedupeKey: `media-sync-force:${row.id}`, runAfter: new Date(Date.now() + 10_000) });
      await logActivity(db, { kind: 'plex-merge', message: `Merged ${ids.length} item${ids.length === 1 ? '' : 's'} into ${req.params.key} on ${row.name}`, data: { serverId: row.id, key: req.params.key, ids } });
      return { ok: true };
    },
  );

  // ---------- 6. Plex Labels Sync & One-Click Webhook Registration ----------

  /** Admin: sync MUSE work tags (or explicit labels) onto Plex item labels (useful with Plex sharing filterMovies/filterTelevision). */
  app.post<{ Params: { id: string }; Body: { serverId?: string; labels?: string[]; replace?: boolean } }>(
    '/api/works/:id/plex-labels',
    {
      schema: {
        params: uuidParam,
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            serverId: { type: 'string', format: 'uuid' },
            labels: { type: 'array', maxItems: 50, items: { type: 'string', minLength: 1, maxLength: 80 } },
            replace: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update Plex labels' });
      const { rows: [work] } = await db.query<{ id: string; title: string; tags: string[] }>(
        `select id, title, tags from work where id = $1`,
        [req.params.id],
      );
      if (!work) return reply.code(404).send({ error: 'Title not found' });
      const labels = [...new Set((req.body?.labels ?? work.tags ?? []).map((t) => t.trim()).filter(Boolean))];
      const items = (await mediaItemsForWork(db, req.params.id, ['plex']))
        .filter((it) => !req.body?.serverId || it.id === req.body.serverId);
      if (!items.length) return reply.code(404).send({ error: 'This title is not matched on any connected Plex server' });
      const updated: string[] = [];
      const errors: string[] = [];
      for (const row of items) {
        const type: PlexType = row.itemType === 'show' ? 'show' : row.itemType === 'album' ? 'album' : 'movie';
        try {
          let missingSection = false;
          await withPlex(db, row, f, async (plex) => {
            let sectionKey = row.sectionKey;
            let existingLabels: string[] | undefined;
            if (!sectionKey) {
              const info = await plex.mediaInfo(row.key);
              sectionKey = info?.librarySectionID ?? '';
              existingLabels = info?.labels;
            }
            if (!sectionKey) {
              missingSection = true;
              return;
            }
            await plex.setLabels(sectionKey, row.key, type, labels, { replace: req.body?.replace ?? true, existingLabels });
          });
          if (missingSection) errors.push(`${row.name}: Could not determine Plex library section`);
          else updated.push(row.name);
        } catch (e) {
          if (!(e instanceof HttpError) && !(e instanceof TypeError)) throw e;
          errors.push(`${row.name}: ${e.message}`);
        }
      }
      if (!updated.length && errors.length) return reply.code(502).send({ error: errors.join('; ') });
      await logActivity(db, { kind: 'plex-labels', workId: work.id, message: `Synced ${labels.length} Plex label${labels.length === 1 ? '' : 's'} for ${work.title} on ${updated.join(', ')}` });
      return { ok: true, labels, updated, ...(errors.length ? { errors } : {}) };
    },
  );

  /** Admin: one-click registration of MUSE's inbound webhook URL on plex.tv (preserves existing third-party webhooks). */
  app.post<{ Body: { baseUrl?: string } }>(
    '/api/plex/webhooks/register',
    {
      schema: {
        body: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: { baseUrl: { type: 'string', maxLength: 500, pattern: '^https?://' } },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can register Plex webhooks' });
      const token = await accountToken(db);
      if (!token) return reply.code(400).send({ error: 'Connect your Plex account first (Settings → Plex and Jellyfin).' });
      const rawBase = (req.body?.baseUrl || (await getSetting<string>(db, 'publicUrl')) || '').trim();
      if (!rawBase) return reply.code(400).send({ error: 'Set your MUSE Public URL in Settings → Auth first (or provide baseUrl).' });
      let parsedBase: URL;
      try {
        parsedBase = new URL(rawBase);
      } catch {
        return reply.code(400).send({ error: 'Invalid Public URL' });
      }
      if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
        return reply.code(400).send({ error: 'Public URL must start with http:// or https://' });
      }
      // Atomic insert-if-absent prevents racing with /api/webhooks/url on first initialization.
      const candidateSecret = randomBytes(18).toString('base64url');
      await db.query(
        `insert into setting (key, value) values ('webhook.secret', $1::jsonb) on conflict (key) do nothing`,
        [JSON.stringify(candidateSecret)],
      );
      const secret = (await getSetting<string>(db, 'webhook.secret')) ?? candidateSecret;
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      const targetPath = `${basePath}/api/webhooks/media`;
      const targetUrl = `${parsedBase.origin}${targetPath}?secret=${encodeURIComponent(secret)}`;
      try {
        const existing = await plexWebhooks(token, { fetch: f });
        // Replace any stale MUSE webhook pointing to the exact same origin + targetPath while preserving unrelated hooks.
        const kept = existing.filter((u) => {
          try {
            const p = new URL(u);
            return !(p.origin === parsedBase.origin && p.pathname === targetPath);
          } catch {
            return true;
          }
        });
        const saved = await plexSetWebhooks(token, [...kept, targetUrl], { fetch: f });
        await logActivity(db, { kind: 'plex-webhook', message: `Registered MUSE webhook on plex.tv (${parsedBase.origin}${targetPath})` });
        return { ok: true, origin: parsedBase.origin, path: targetPath, totalWebhooks: saved.length };
      } catch (e) {
        // Never echo upstream error bodies here because they may include webhook URLs containing secrets/tokens.
        if (e instanceof HttpError && e.status === 401) {
          return reply.code(401).send({ error: 'Plex sign-in expired. Reconnect your Plex account in Settings → Plex and Jellyfin.' });
        }
        if (e instanceof HttpError && (e.status === 402 || e.status === 403)) {
          return reply.code(403).send({ error: 'Plex refused webhook registration (a Plex Pass account is required for webhooks).' });
        }
        if (e instanceof HttpError) {
          return reply.code(502).send({ error: `plex.tv refused webhook update (HTTP ${e.status}).` });
        }
        if (e instanceof TypeError) {
          return reply.code(502).send({ error: 'Couldn’t reach plex.tv to update webhooks.' });
        }
        throw e;
      }
    },
  );
}
