// Plex operations: real stream inspection & SRT subtitles, artwork/metadata curation, and server health/bandwidth/maintenance.
import { writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { HttpError, type Fetch, type PlexMediaInfo, type PlexType } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity } from './jobs.ts';
import { refreshMediaServers, withPlex, type ServerRow } from './routes-mediaserver.ts';
import type { MetadataKeys } from './routes-acquire.ts';

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const OPENSUBTITLES = 'https://api.opensubtitles.com/api/v1';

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
    if (is4k && burnSubs.length > 0 && !hasCleanTextSub) {
      out.push({
        code: 'burn_in_subs',
        severity: 'warn',
        message: `4K file only has image/ASS subtitles (${[...new Set(burnSubs.map((s) => s.codec?.toUpperCase()))].join(', ')}) — enabling them forces a 4K video burn-in transcode. Grab an SRT copy to direct play.`,
      });
    }
    const nonEnglishAudio = audio.length > 0 && audio.every((a) => a.languageCode && !/^(eng|en|und)$/i.test(a.languageCode));
    const hasEnglishSub = subs.some((s) => /^(eng|en)$/i.test(s.languageCode ?? ''));
    if (nonEnglishAudio && !hasEnglishSub) {
      out.push({
        code: 'missing_subtitles',
        severity: 'warn',
        message: `Audio is ${audio[0]!.language ?? audio[0]!.languageCode} with no English subtitle track.`,
      });
    }
  }
  return out;
}

export type SubtitleCandidate = {
  fileId: number;
  release: string;
  language: string;
  hearingImpaired: boolean;
  downloadCount: number;
  ratings: number;
  fromTrusted: boolean;
};

async function openSubtitlesKey(db: pg.Pool): Promise<string | undefined> {
  const keys = await getSetting<MetadataKeys & { opensubtitles?: string }>(db, 'metadataKeys');
  return keys?.opensubtitles || process.env.OPENSUBTITLES_API_KEY || undefined;
}

async function plexItemsForWork(db: pg.Pool, workId: string) {
  return (await db.query<ServerRow & { key: string; sectionKey: string; itemType: string }>(
    `select m.id, m.kind, m.name, m.settings, mi.key, mi.section_key as "sectionKey", mi.type as "itemType"
     from media_item mi join media_server m on m.id = mi.server_id
     where mi.work_id = $1 and m.kind = 'plex' and mi.type in ('movie', 'show', 'album')
     order by m.name`,
    [workId],
  )).rows;
}

export function plexOpsRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  const fetchImpl = f ?? fetch;

  // ---------- 2. Real Stream Inspector, Subtitles & Plex Media Actions ----------

  /** Reads live analyzed stream tracks (HDR, audio, subtitles) and health diagnostics from Plex for a work. */
  app.get<{ Params: { id: string } }>('/api/works/:id/media-info', { schema: { params: uuidParam } }, async (req) => {
    const items = await plexItemsForWork(db, req.params.id);
    const servers = [];
    for (const row of items) {
      try {
        const info = await withPlex(db, row, f, (p) => p.mediaInfo(row.key));
        if (!info) continue;
        servers.push({
          serverId: row.id,
          serverName: row.name,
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

  /** Admin: run Plex Analyze or Refresh Metadata on a single title. */
  app.post<{ Params: { id: string }; Body: { serverId: string; key: string; action: 'analyze' | 'refresh' } }>('/api/works/:id/plex-action', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key', 'action'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, action: { enum: ['analyze', 'refresh'] } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run Plex actions' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Plex server not found' });
    try {
      await withPlex(db, row, f, (p) => (req.body.action === 'analyze' ? p.analyze(req.body.key) : p.refreshMetadata(req.body.key)));
    } catch (e) {
      if (e instanceof HttpError || e instanceof TypeError) return reply.code(502).send({ error: `Plex refused: ${e.message}` });
      throw e;
    }
    await logActivity(db, { kind: 'plex-action', workId: req.params.id, message: `Requested Plex ${req.body.action === 'analyze' ? 'analysis' : 'metadata refresh'} on ${row.name}` });
    return { ok: true };
  });

  /** Search OpenSubtitles REST API for clean SRT subtitles matching this work (by IMDb/TMDB ID or title). */
  app.post<{ Params: { id: string }; Body: { language?: string } }>('/api/works/:id/subtitles/search', {
    schema: { params: uuidParam, body: { type: 'object', additionalProperties: false, properties: { language: { type: 'string', pattern: '^[a-z]{2,3}$' } } } },
  }, async (req, reply) => {
    const apiKey = await openSubtitlesKey(db);
    if (!apiKey) return reply.code(400).send({ error: 'Set OPENSUBTITLES_API_KEY (or add it in Settings → Metadata keys) to search subtitles.' });
    const { rows: [w] } = await db.query<{ title: string; year: number | null; kind: string; imdb: string | null; tmdb: string | null }>(
      `select w.title, w.year, w.kind,
         (select value from external_id where work_id = w.id and provider = 'imdb' and status = 'current' limit 1) as imdb,
         (select value from external_id where work_id = w.id and provider = 'tmdb' and status = 'current' limit 1) as tmdb
       from work w where w.id = $1`,
      [req.params.id],
    );
    if (!w) return reply.code(404).send({ error: 'Title not found' });
    const qs = new URLSearchParams({ languages: req.body?.language ?? 'en' });
    if (w.imdb) qs.set('imdb_id', w.imdb.replace(/^tt/i, ''));
    else if (w.tmdb) qs.set('tmdb_id', w.tmdb);
    else qs.set('query', w.title);
    const res = await fetchImpl(`${OPENSUBTITLES}/subtitles?${qs}`, {
      headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', accept: 'application/json' },
    });
    if (!res.ok) return reply.code(502).send({ error: `OpenSubtitles returned HTTP ${res.status}` });
    const body = (await res.json()) as { data?: { attributes?: { language?: string; release?: string; hearing_impaired?: boolean; download_count?: number; ratings?: number; from_trusted?: boolean; files?: { file_id?: number }[] } }[] };
    const results: SubtitleCandidate[] = (body.data ?? [])
      .map((d) => d.attributes)
      .filter((a): a is NonNullable<typeof a> => Boolean(a?.files?.[0]?.file_id))
      .slice(0, 15)
      .map((a) => ({
        fileId: Number(a.files![0]!.file_id),
        release: String(a.release ?? w.title),
        language: String(a.language ?? (req.body?.language ?? 'en')),
        hearingImpaired: Boolean(a.hearing_impaired),
        downloadCount: Number(a.download_count ?? 0),
        ratings: Number(a.ratings ?? 0),
        fromTrusted: Boolean(a.from_trusted),
      }));
    return { results };
  });

  /** Admin: download an OpenSubtitles SRT right next to a library video file and ask Plex to refresh that folder. */
  app.post<{ Params: { id: string }; Body: { fileId: number; targetFileId: string; language?: string } }>('/api/works/:id/subtitles/download', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['fileId', 'targetFileId'], additionalProperties: false, properties: { fileId: { type: 'integer', minimum: 1 }, targetFileId: { type: 'string', format: 'uuid' }, language: { type: 'string', pattern: '^[a-z]{2,3}$' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can save subtitle files' });
    const apiKey = await openSubtitlesKey(db);
    if (!apiKey) return reply.code(400).send({ error: 'OpenSubtitles API key not configured.' });
    const { rows: [file] } = await db.query<{ path: string }>(`select path from file where id = $1 and work_id = $2`, [req.body.targetFileId, req.params.id]);
    if (!file) return reply.code(404).send({ error: 'Video file not found for this title' });

    const dlRes = await fetchImpl(`${OPENSUBTITLES}/download`, {
      method: 'POST',
      headers: { 'Api-Key': apiKey, 'User-Agent': 'Muse360 v1.0', 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ file_id: req.body.fileId, sub_format: 'srt' }),
    });
    if (!dlRes.ok) return reply.code(502).send({ error: `OpenSubtitles download failed (HTTP ${dlRes.status})` });
    const { link } = (await dlRes.json()) as { link?: string };
    if (!link) return reply.code(502).send({ error: 'OpenSubtitles returned no download link' });

    const srtRes = await fetchImpl(link, { headers: { 'User-Agent': 'Muse360 v1.0' } });
    if (!srtRes.ok) return reply.code(502).send({ error: `Couldn’t fetch subtitle file (HTTP ${srtRes.status})` });
    const srtText = await srtRes.text();

    const lang = req.body.language ?? 'en';
    const ext = extname(file.path);
    const stem = ext ? file.path.slice(0, -ext.length) : file.path;
    const outPath = `${stem}.${lang}.srt`;
    await writeFile(outPath, srtText, 'utf8');
    await refreshMediaServers(db, [dirname(outPath)], f).catch(() => {});
    await logActivity(db, { kind: 'subtitle-downloaded', workId: req.params.id, message: `Saved ${lang.toUpperCase()} SRT subtitle next to ${file.path.split('/').pop()}` });
    return { ok: true, path: outPath };
  });

  // ---------- 3. Artwork & Metadata Curation ----------

  /** Available posters & backdrops from TMDB + Plex, plus current Plex sort title / edition. */
  app.get<{ Params: { id: string } }>('/api/works/:id/plex-artwork', { schema: { params: uuidParam } }, async (req) => {
    const { rows: [src] } = await db.query<{ payload: Record<string, any> | null }>(
      `select s.payload from work w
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
    for (const p of (src?.payload?.images?.posters ?? []) as { file_path?: string }[]) addPoster(p.file_path);
    for (const b of (src?.payload?.images?.backdrops ?? []) as { file_path?: string }[]) addArt(b.file_path);

    const items = await plexItemsForWork(db, req.params.id);
    const servers = [];
    for (const row of items) {
      try {
        const [info, posters, arts] = await withPlex(db, row, f, (p) => Promise.all([
          p.mediaInfo(row.key),
          p.posters(row.key).catch(() => []),
          p.arts(row.key).catch(() => []),
        ]));
        servers.push({
          serverId: row.id,
          serverName: row.name,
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

  /** Admin: push a poster or backdrop URL to Plex and lock it. */
  app.post<{ Params: { id: string }; Body: { serverId: string; key: string; kind: 'poster' | 'art'; url: string } }>('/api/works/:id/plex-artwork', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key', 'kind', 'url'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, kind: { enum: ['poster', 'art'] }, url: { type: 'string', pattern: '^https?://' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update Plex artwork' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Plex server not found' });
    await withPlex(db, row, f, (p) => (req.body.kind === 'poster' ? p.setPoster(req.body.key, req.body.url) : p.setArt(req.body.key, req.body.url)));
    await logActivity(db, { kind: 'plex-artwork', workId: req.params.id, message: `Updated ${req.body.kind === 'poster' ? 'poster' : 'backdrop'} on ${row.name}` });
    return { ok: true };
  });

  /** Admin: edit and lock sort title, edition title, or summary on Plex. */
  app.patch<{ Params: { id: string }; Body: { serverId: string; key: string; titleSort?: string; editionTitle?: string; summary?: string } }>('/api/works/:id/plex-metadata', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['serverId', 'key'], additionalProperties: false, properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 }, titleSort: { type: 'string', maxLength: 200 }, editionTitle: { type: 'string', maxLength: 120 }, summary: { type: 'string', maxLength: 4000 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit Plex metadata' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.body.serverId]);
    if (!row) return reply.code(404).send({ error: 'Plex server not found' });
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

  /** Admin: push custom artwork onto any Plex collection (e.g., Leaving Soon or subscribed list collections). */
  app.post<{ Params: { serverId: string; key: string }; Body: { kind: 'poster' | 'art'; url: string } }>('/api/collections/:serverId/:key/artwork', {
    schema: {
      params: { type: 'object', properties: { serverId: { type: 'string', format: 'uuid' }, key: { type: 'string', minLength: 1 } } },
      body: { type: 'object', required: ['kind', 'url'], additionalProperties: false, properties: { kind: { enum: ['poster', 'art'] }, url: { type: 'string', pattern: '^https?://' } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can update collection artwork' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.serverId]);
    if (!row) return reply.code(404).send({ error: 'Plex server not found' });
    await withPlex(db, row, f, (p) => (req.body.kind === 'poster' ? p.setPoster(req.params.key, req.body.url) : p.setArt(req.params.key, req.body.url)));
    await logActivity(db, { kind: 'plex-artwork', message: `Updated collection ${req.body.kind} on ${row.name}` });
    return { ok: true };
  });

  // ---------- 4. Plex Server Health, Bandwidth History & Maintenance Ops ----------

  /** Admin: live Plex server version, update availability, CPU/RAM sparkline, LAN vs WAN bandwidth, and unavailable files. */
  app.get<{ Params: { id: string } }>('/api/media-servers/:id/health', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view server health' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Media server not found' });
    if (row.kind !== 'plex') return reply.code(400).send({ error: 'Server health telemetry is currently supported for Plex servers' });

    return withPlex(db, row, f, async (plex) => {
      const [id, update, resources, bandwidth, sections] = await Promise.all([
        plex.identity(),
        plex.checkUpdate().catch(() => ({ updateAvailable: false })),
        plex.resources(6).catch(() => []),
        plex.bandwidth(4).catch(() => []),
        plex.sections().catch(() => []),
      ]);
      const unavailable: { ratingKey: string; title: string; sectionKey: string; sectionTitle: string; file?: string }[] = [];
      for (const s of sections.filter((x) => x.type === 'movie' || x.type === 'show')) {
        const missing = await plex.unavailableItems(s.key).catch(() => []);
        for (const it of missing) {
          unavailable.push({ ratingKey: it.ratingKey, title: it.title, sectionKey: s.key, sectionTitle: s.title, file: it.files[0] });
        }
      }
      const lanBytes = bandwidth.filter((b) => b.lan).reduce((n, b) => n + b.bytes, 0);
      const wanBytes = bandwidth.filter((b) => !b.lan).reduce((n, b) => n + b.bytes, 0);
      const latestRes = resources.at(-1);
      return {
        serverId: row.id,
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
  app.get<{ Querystring: { timespan?: number } }>('/api/stats/bandwidth', {
    schema: { querystring: { type: 'object', additionalProperties: false, properties: { timespan: { type: 'integer', minimum: 1, maximum: 6 } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view server bandwidth' });
    const timespan = req.query.timespan ?? 4;
    const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind = 'plex' order by name`);
    const byBucket = new Map<number, { at: number; lanBytes: number; wanBytes: number }>();
    let totalLan = 0, totalWan = 0;
    for (const row of servers) {
      const samples = await withPlex(db, row, f, (p) => p.bandwidth(timespan)).catch(() => []);
      for (const s of samples) {
        const cur = byBucket.get(s.at) ?? { at: s.at, lanBytes: 0, wanBytes: 0 };
        if (s.lan) { cur.lanBytes += s.bytes; totalLan += s.bytes; } else { cur.wanBytes += s.bytes; totalWan += s.bytes; }
        byBucket.set(s.at, cur);
      }
    }
    const series = [...byBucket.values()].sort((a, b) => a.at - b.at);
    return { timespan, totalLan, totalWan, series };
  });

  /** Admin: run Plex maintenance actions (Empty Trash, Clean Bundles, Optimize Database). */
  app.post<{ Params: { id: string }; Body: { action: 'empty-trash' | 'clean-bundles' | 'optimize-db'; sectionKey?: string } }>('/api/media-servers/:id/maintenance', {
    schema: {
      params: uuidParam,
      body: { type: 'object', required: ['action'], additionalProperties: false, properties: { action: { enum: ['empty-trash', 'clean-bundles', 'optimize-db'] }, sectionKey: { type: 'string', maxLength: 32 } } },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can run maintenance' });
    const { rows: [row] } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where id = $1 and kind = 'plex'`, [req.params.id]);
    if (!row) return reply.code(404).send({ error: 'Plex server not found' });

    const label = await withPlex(db, row, f, async (plex) => {
      if (req.body.action === 'empty-trash') {
        const sections = req.body.sectionKey ? [{ key: req.body.sectionKey }] : await plex.sections();
        for (const s of sections) await plex.emptyTrash(s.key);
        return req.body.sectionKey ? `Emptied trash for library ${req.body.sectionKey} on ${row.name}` : `Emptied trash across ${sections.length} libraries on ${row.name}`;
      }
      if (req.body.action === 'clean-bundles') {
        await plex.cleanBundles();
        return `Started cleaning unused bundles on ${row.name}`;
      }
      await plex.optimizeDatabase();
      return `Started optimizing Plex database on ${row.name}`;
    });
    await logActivity(db, { kind: 'plex-maintenance', message: label, data: { serverId: row.id, action: req.body.action } });
    return { ok: true, message: label };
  });
}
