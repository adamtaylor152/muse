// Media server operations: real stream inspection & SRT subtitles, artwork/metadata curation, and server health/bandwidth/maintenance (Plex, Jellyfin & Emby).
import { cachedJson } from '@muse/cache';
import { HttpError, type Fetch, type JellyfinServer, type PlexMediaInfo, type PlexType } from '@muse/mediaserver';
import { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity } from './jobs.ts';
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
      const [id, update, resources, bandwidth, sections] = await Promise.all([
        plex.identity(),
        plex.checkUpdate().catch(() => ({ updateAvailable: false })),
        plex.resources(6).catch(() => []),
        plex.bandwidth(4, { since: bwSince }).catch(() => []),
        plex.sections().catch(() => []),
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
}
