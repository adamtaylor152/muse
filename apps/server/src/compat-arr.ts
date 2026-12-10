// Sonarr & Radarr v3 API compatibility bridge for mobile apps (nzb360, LunaSea, Ruddarr),
// dashboard widgets (Homepage, Homarr), and automation tools (autobrr).
import { createHash } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import type { Tmdb } from '@muse/metadata';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { pushRelease, queueSnapshot, type PushReleaseInput } from './acquire.ts';
import { can } from './auth.ts';
import { museVersion } from './diagnostics.ts';
import { enqueue, logActivity } from './jobs.ts';
import { addToLibrary } from './library.ts';

const START_TIME = new Date().toISOString();

/** Deterministic positive 31-bit integer ID from any UUID (stable across restarts for *arr clients). */
export function stableArrId(uuid: string): number {
  const hash = createHash('sha256').update(uuid).digest();
  return (hash.readUInt32BE(0) & 0x7fff_ffff) || 1;
}

const sortTitle = (t: string) => t.toLowerCase().replace(/^(?:the|an?)\s+/i, '').trim();

const tmdbImages = (posterPath?: string | null, backdropPath?: string | null) => {
  const images: { coverType: string; remoteUrl: string }[] = [];
  if (posterPath) images.push({ coverType: 'poster', remoteUrl: `https://image.tmdb.org/t/p/w500${posterPath}` });
  if (backdropPath) images.push({ coverType: 'fanart', remoteUrl: `https://image.tmdb.org/t/p/w1280${backdropPath}` });
  return images;
};

const MAX_COMPAT_OFFSET = 1_000_000;

function parseCompatPagination(query: { page?: unknown; pageSize?: unknown }): { page: number; pageSize: number; offset: number } | { error: string } {
  const parsePosInt = (raw: unknown, fallback: number, name: string): number | { error: string } => {
    if (raw === undefined || raw === '') return fallback;
    if (typeof raw !== 'string' && typeof raw !== 'number') return { error: `${name} must be a positive integer` };
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) return { error: `${name} must be a positive integer` };
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 1) return { error: `${name} must be a positive integer` };
    return n;
  };
  const page = parsePosInt(query.page, 1, 'page');
  if (typeof page !== 'number') return page;
  const rawPageSize = parsePosInt(query.pageSize, 50, 'pageSize');
  if (typeof rawPageSize !== 'number') return rawPageSize;
  const pageSize = Math.min(200, rawPageSize);
  const offset = (page - 1) * pageSize;
  if (!Number.isSafeInteger(offset) || offset > MAX_COMPAT_OFFSET) {
    return { error: 'Pagination offset exceeds maximum allowed range' };
  }
  return { page, pageSize, offset };
}

function parseCalendarBound(raw: unknown, fallbackDaysOffset: number): { value?: string; error?: string } {
  if (raw === undefined || raw === '') {
    return { value: new Date(Date.now() + fallbackDaysOffset * 86_400_000).toISOString().slice(0, 10) };
  }
  if (typeof raw !== 'string') {
    return { error: 'Calendar date bound must be a single valid date or ISO-8601 timestamp' };
  }
  const trimmed = raw.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:([T ])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(trimmed);
  if (!m) {
    return { error: `Invalid calendar date bound: ${raw}` };
  }
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return { error: `Invalid calendar date bound: ${raw}` };
  }
  if (m[4]) {
    const h = Number(m[5]), mi = Number(m[6]), s = m[7] ? Number(m[7]) : 0;
    if (h > 23 || mi > 59 || s > 59) return { error: `Invalid calendar date bound: ${raw}` };
    const iso = m[9] ? trimmed.replace(' ', 'T') : `${trimmed.replace(' ', 'T')}Z`;
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return { error: `Invalid calendar date bound: ${raw}` };
    return { value: parsed.toISOString().slice(0, 10) };
  }
  return { value: `${m[1]}-${m[2]}-${m[3]}` };
}

type CompatDeps = { db: pg.Pool; tmdb?: Tmdb; fetch?: typeof fetch };

export function compatArrRoutes(app: FastifyInstance, { db, tmdb, fetch: f }: CompatDeps) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (req.user && !can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can access the *arr compatibility API' });
      return false;
    }
    return true;
  };

  for (const kind of ['radarr', 'sonarr'] as const) {
    const prefix = `/api/compat/${kind}/api/v3`;
    const isRadarr = kind === 'radarr';
    const workKind = isRadarr ? 'movie' : 'series';
    const rootKind = workKind;

    app.get(`${prefix}/system/status`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      return {
        appName: isRadarr ? 'Radarr' : 'Sonarr',
        instanceName: 'Muse 360',
        version: isRadarr ? '5.14.0.9383' : '4.0.10.2544',
        museVersion: museVersion(),
        buildTime: START_TIME,
        isDebug: false,
        isProduction: true,
        isAdmin: true,
        isUserInteractive: false,
        startupPath: process.cwd(),
        appData: process.cwd(),
        osName: process.platform,
        osVersion: process.version,
        isNetCore: true,
        isLinux: process.platform === 'linux',
        isOsx: process.platform === 'darwin',
        isWindows: process.platform === 'win32',
        branch: 'main',
        authentication: 'apiKey',
        urlBase: `/api/compat/${kind}`,
        runtimeVersion: process.version,
        runtimeName: 'Node.js',
        startTime: START_TIME,
      };
    });

    app.get(`${prefix}/health`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const { rows } = await db.query<{ kind: string; tone: string; title: string; detail: string | null }>(
        `select kind, tone, title, detail from attention where resolved_at is null order by created_at desc limit 50`,
      );
      return rows.map((r) => ({
        source: `Muse:${r.kind}`,
        type: r.tone === 'problem' ? 'error' : 'warning',
        message: r.detail ? `${r.title} — ${r.detail}` : r.title,
        wikiUrl: '',
      }));
    });

    app.get(`${prefix}/rootfolder`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const { rows } = await db.query<{ id: string; path: string }>(
        `select id, path from root_folder where kind = $1 order by path`,
        [rootKind],
      );
      return Promise.all(rows.map(async (r) => {
        try {
          const s = await statfs(r.path);
          return {
            id: stableArrId(r.id),
            museId: r.id,
            path: r.path,
            accessible: true,
            freeSpace: Number(s.bavail) * Number(s.bsize),
            unmappedFolders: [],
          };
        } catch {
          return { id: stableArrId(r.id), museId: r.id, path: r.path, accessible: false, freeSpace: 0, unmappedFolders: [] };
        }
      }));
    });

    app.get(`${prefix}/qualityprofile`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const { rows } = await db.query<{ id: string; name: string; is_default: boolean }>(
        `select id, name, is_default from quality_target order by is_default desc, name`,
      );
      return rows.map((r) => ({
        id: stableArrId(r.id),
        museId: r.id,
        name: r.name,
        upgradeAllowed: true,
        cutoff: 1,
        items: [],
      }));
    });

    app.get<{ Querystring: { page?: string; pageSize?: string } }>(`${prefix}/queue`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const paging = parseCompatPagination(req.query);
      if ('error' in paging) return reply.code(400).send({ error: paging.error });
      const { page, pageSize, offset } = paging;
      const live = new Map(queueSnapshot().map((q) => [q.grabId, q]));
      const { rows } = await db.query<{
        id: string; work_id: string; status: string; release: { title?: string; protocol?: string; sizeBytes?: number; indexer?: string };
        error: string | null; grabbed_at: string; work_title: string; client_name: string | null;
      }>(
        `select g.id, g.work_id, g.status, g.release, g.error, g.grabbed_at, w.title as work_title, dc.name as client_name
         from grab g
         join work w on w.id = g.work_id
         left join download_client dc on dc.id = g.client_id
         where w.kind = $1 and g.status in ('grabbed', 'downloading', 'importing')
         order by g.grabbed_at desc
         limit $2 offset $3`,
        [workKind, pageSize, offset],
      );
      const totalRecords = (await db.query<{ n: number }>(
        `select count(*)::int as n from grab g join work w on w.id = g.work_id where w.kind = $1 and g.status in ('grabbed', 'downloading', 'importing')`,
        [workKind],
      )).rows[0]?.n ?? 0;
      const records = rows.map((r) => {
        const snap = live.get(r.id);
        const totalSize = (snap?.sizeBytes && snap.sizeBytes > 0 ? snap.sizeBytes : undefined) ?? r.release?.sizeBytes ?? 0;
        const sizeleft = r.status === 'importing'
          ? 0
          : snap
            ? (snap.sizeBytes > 0 && Number.isFinite(snap.downloadedBytes)
              ? Math.max(0, Math.round(snap.sizeBytes - snap.downloadedBytes))
              : Math.max(0, Math.round(totalSize * (1 - snap.progress))))
            : null;
        return {
          id: stableArrId(r.id),
          [isRadarr ? 'movieId' : 'seriesId']: stableArrId(r.work_id),
          title: r.release?.title ?? r.work_title,
          size: totalSize,
          sizeleft,
          status: r.status === 'importing' ? 'completed' : (snap?.state === 'paused' ? 'paused' : 'downloading'),
          trackedDownloadStatus: r.error ? 'warning' : 'ok',
          trackedDownloadState: r.status === 'importing' ? 'importPending' : 'downloading',
          protocol: r.release?.protocol === 'usenet' ? 'usenet' : 'torrent',
          downloadClient: r.client_name ?? 'Download client',
          indexer: r.release?.indexer ?? '',
          added: r.grabbed_at,
          errorMessage: r.error ?? undefined,
        };
      });
      return { page, pageSize, sortKey: 'timeleft', sortDirection: 'ascending', totalRecords, records };
    });

    app.get<{ Querystring: { start?: string; end?: string } }>(`${prefix}/calendar`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const startBound = parseCalendarBound(req.query.start, -7);
      if (startBound.error) return reply.code(400).send({ error: startBound.error });
      const endBound = parseCalendarBound(req.query.end, 30);
      if (endBound.error) return reply.code(400).send({ error: endBound.error });
      const start = startBound.value!;
      const end = endBound.value!;
      if (isRadarr) {
        const { rows } = await db.query<{
          id: string; title: string; year: number | null; monitored: boolean; release_date: string | null;
          tmdb_id: string | null; overview: string | null; poster: string | null; has_file: boolean;
        }>(
          `select w.id, w.title, w.year, w.monitored,
                  s.payload->>'release_date' as release_date,
                  xt.value as tmdb_id,
                  s.payload->>'overview' as overview,
                  s.payload->>'poster_path' as poster,
                  exists(select 1 from file f where f.work_id = w.id) as has_file
           from work w
           left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
           left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
           where w.added_at is not null and w.kind = 'movie' and w.status = 'active'
             and nullif(s.payload->>'release_date', '') between $1 and $2
           order by release_date asc limit 200`,
          [start, end],
        );
        return rows.map((r) => ({
          id: stableArrId(r.id),
          title: r.title,
          sortTitle: sortTitle(r.title),
          year: r.year ?? 0,
          monitored: r.monitored,
          hasFile: r.has_file,
          inCinemas: r.release_date,
          digitalRelease: r.release_date,
          tmdbId: r.tmdb_id ? Number(r.tmdb_id) : 0,
          overview: r.overview ?? '',
          images: tmdbImages(r.poster),
        }));
      }
      const { rows } = await db.query<{
        unit_id: string; work_id: string; work_title: string; ep_title: string | null;
        season: number; episode: number; air_date: string; monitored: boolean; has_file: boolean; tvdb_id: string | null;
      }>(
        `select u.id as unit_id, w.id as work_id, w.title as work_title, u.title as ep_title,
                coalesce((u.numbering->'aired'->>'season')::int, 0) as season,
                coalesce((u.numbering->'aired'->>'episode')::int, 0) as episode,
                u.air_date::text as air_date, u.monitored,
                exists(select 1 from file f where f.work_id = w.id and u.id = any (f.unit_ids)) as has_file,
                xv.value as tvdb_id
         from unit u
         join work w on w.id = u.work_id
         left join external_id xv on xv.work_id = w.id and xv.provider = 'tvdb' and xv.status = 'current'
         where w.added_at is not null and w.kind = 'series' and w.status = 'active'
           and u.kind = 'episode' and u.air_date::text between $1 and $2
         order by u.air_date asc, season asc, episode asc limit 300`,
        [start, end],
      );
      return rows.map((r) => ({
        id: stableArrId(r.unit_id),
        seriesId: stableArrId(r.work_id),
        tvdbId: r.tvdb_id ? Number(r.tvdb_id) : 0,
        seasonNumber: r.season,
        episodeNumber: r.episode,
        title: r.ep_title ?? `Episode ${r.episode}`,
        airDate: r.air_date,
        airDateUtc: `${r.air_date}T00:00:00Z`,
        hasFile: r.has_file,
        monitored: r.monitored,
        series: { id: stableArrId(r.work_id), title: r.work_title, sortTitle: sortTitle(r.work_title) },
      }));
    });

    app.get<{ Querystring: { page?: string; pageSize?: string } }>(`${prefix}/wanted/missing`, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const paging = parseCompatPagination(req.query);
      if ('error' in paging) return reply.code(400).send({ error: paging.error });
      const { page, pageSize, offset } = paging;
      if (isRadarr) {
        const { rows } = await db.query<{ id: string; title: string; year: number | null; monitored: boolean; tmdb_id: string | null }>(
          `select w.id, w.title, w.year, w.monitored, xt.value as tmdb_id
           from work w
           left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
           where w.added_at is not null and w.kind = 'movie' and w.status = 'active' and w.monitored
             and not exists (select 1 from file f where f.work_id = w.id)
           order by w.added_at desc limit $1 offset $2`,
          [pageSize, offset],
        );
        const totalRecords = (await db.query<{ n: number }>(
          `select count(*)::int as n from work w
           where w.added_at is not null and w.kind = 'movie' and w.status = 'active' and w.monitored
             and not exists (select 1 from file f where f.work_id = w.id)`,
        )).rows[0]?.n ?? 0;
        return {
          page, pageSize, sortKey: 'title', sortDirection: 'ascending', totalRecords,
          records: rows.map((r) => ({ id: stableArrId(r.id), title: r.title, year: r.year ?? 0, monitored: r.monitored, hasFile: false, tmdbId: r.tmdb_id ? Number(r.tmdb_id) : 0 })),
        };
      }
      const { rows } = await db.query<{
        unit_id: string; work_id: string; work_title: string; ep_title: string | null;
        season: number; episode: number; air_date: string | null;
      }>(
        `select u.id as unit_id, w.id as work_id, w.title as work_title, u.title as ep_title,
                coalesce((u.numbering->'aired'->>'season')::int, 0) as season,
                coalesce((u.numbering->'aired'->>'episode')::int, 0) as episode,
                u.air_date::text as air_date
         from unit u join work w on w.id = u.work_id
         where w.added_at is not null and w.kind = 'series' and w.status = 'active' and w.monitored
           and u.kind = 'episode' and u.status = 'active' and u.monitored and (u.air_date is null or u.air_date <= current_date)
           and not exists (select 1 from file f where f.work_id = w.id and u.id = any (f.unit_ids))
         order by u.air_date desc nulls last limit $1 offset $2`,
        [pageSize, offset],
      );
      const totalRecords = (await db.query<{ n: number }>(
        `select count(*)::int as n from unit u join work w on w.id = u.work_id
         where w.added_at is not null and w.kind = 'series' and w.status = 'active' and w.monitored
           and u.kind = 'episode' and u.status = 'active' and u.monitored and (u.air_date is null or u.air_date <= current_date)
           and not exists (select 1 from file f where f.work_id = w.id and u.id = any (f.unit_ids))`,
      )).rows[0]?.n ?? 0;
      return {
        page, pageSize, sortKey: 'airDateUtc', sortDirection: 'descending', totalRecords,
        records: rows.map((r) => ({
          id: stableArrId(r.unit_id),
          seriesId: stableArrId(r.work_id),
          seasonNumber: r.season,
          episodeNumber: r.episode,
          title: r.ep_title ?? `Episode ${r.episode}`,
          airDate: r.air_date,
          hasFile: false,
          monitored: true,
          series: { id: stableArrId(r.work_id), title: r.work_title },
        })),
      };
    });

    /** autobrr native Sonarr/Radarr release push compatibility! */
    app.post<{ Body: PushReleaseInput & { size?: number } }>(`${prefix}/release/push`, {
      schema: {
        body: {
          type: 'object',
          required: ['title', 'downloadUrl', 'protocol'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 500 },
            downloadUrl: { type: 'string', minLength: 1, maxLength: 2000 },
            protocol: { enum: ['torrent', 'usenet'] },
            indexer: { type: 'string', maxLength: 200 },
            size: { type: 'number', minimum: 0 },
            sizeBytes: { type: 'number', minimum: 0 },
            seeders: { type: 'integer', minimum: 0 },
            publishDate: { type: 'string', maxLength: 100 },
            infoHash: { type: 'string', maxLength: 128 },
            guid: { type: 'string', maxLength: 500 },
            categories: { type: 'array', items: { type: 'integer' } },
            flags: { type: 'array', items: { type: 'string' } },
            dryRun: { type: 'boolean' },
          },
        },
      },
    }, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const body = req.body;
      const normalized: PushReleaseInput = {
        title: body.title,
        downloadUrl: body.downloadUrl,
        protocol: body.protocol,
        indexer: body.indexer,
        sizeBytes: body.sizeBytes ?? (typeof body.size === 'number' && Number.isFinite(body.size) ? body.size : undefined),
        seeders: body.seeders,
        publishDate: body.publishDate,
        infoHash: body.infoHash,
        guid: body.guid,
        categories: body.categories,
        flags: body.flags,
        dryRun: body.dryRun,
      };
      const result = await pushRelease(db, normalized, f);
      const approved = result.decision === 'grabbed' || result.decision === 'would-grab' || result.decision === 'delayed';
      return reply.code(200).send([{
        ...result,
        approved,
        rejected: !approved,
        rejections: result.rejections.length ? result.rejections : (approved ? [] : [result.verdict || 'Rejected']),
        title: body.title,
        guid: body.guid ?? '',
      }]);
    });

    /** Command triggers from mobile *arr clients (Search, RssSync, Refresh). */
    app.post<{ Body: { name: string; movieIds?: number[]; seriesId?: number } }>(`${prefix}/command`, {
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 100 },
            movieIds: { type: 'array', items: { type: 'integer' } },
            seriesId: { type: 'integer' },
          },
        },
      },
    }, async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const cmd = req.body.name;
      const queued: string[] = [];
      if (/^rsssync$/i.test(cmd)) {
        await enqueue(db, 'rss-sync', { manual: true }, { dedupeKey: 'compat:rss-sync', priority: 10 });
        queued.push('rss-sync');
      } else if (/^missing(movies|episode)search$/i.test(cmd)) {
        await enqueue(db, 'search-missing', { kind: workKind }, { dedupeKey: `compat:search-missing:${workKind}`, priority: 10 });
        queued.push(`search-missing:${workKind}`);
      } else if (/^(moviessearch|seriessearch|refreshmovie|refreshseries)$/i.test(cmd)) {
        const wantedIds = new Set<number>([...(req.body.movieIds ?? []), ...(req.body.seriesId !== undefined ? [req.body.seriesId] : [])]);
        const { rows } = await db.query<{ id: string }>(`select id from work where added_at is not null and kind = $1 and status = 'active'`, [workKind]);
        const jobKind = /^refresh/i.test(cmd) ? 'refresh-metadata' : 'search-work';
        let targetIds: string[];
        if (wantedIds.size === 0) {
          targetIds = rows.map((r) => r.id);
        } else {
          const byArrId = new Map<number, string[]>();
          for (const row of rows) {
            const arrId = stableArrId(row.id);
            const list = byArrId.get(arrId) ?? [];
            list.push(row.id);
            byArrId.set(arrId, list);
          }
          targetIds = [];
          for (const wanted of wantedIds) {
            const matches = byArrId.get(wanted) ?? [];
            if (matches.length > 1) {
              return reply.code(409).send({ error: `Ambiguous ${workKind} bridge ID ${wanted} matches multiple active titles` });
            }
            if (matches.length === 1) targetIds.push(matches[0]!);
          }
        }
        for (const workId of targetIds) {
          await enqueue(db, jobKind, { workId }, { dedupeKey: `${jobKind}:${workId}`, priority: 10 });
          queued.push(`${jobKind}:${workId}`);
        }
      } else {
        return reply.code(400).send({ error: `Unsupported ${kind} command: ${cmd}` });
      }
      return reply.code(201).send({
        id: Math.floor(Date.now() / 1000) & 0x7fff_ffff,
        name: cmd,
        commandName: cmd,
        status: 'queued',
        queued: queued.length,
        started: new Date().toISOString(),
      });
    });
  }

  async function resolveCompatRouting(kind: 'movie' | 'series', rootFolderPath?: string, qualityProfileId?: number): Promise<{ rootFolderId?: string; targetId?: string; error?: string; statusCode?: number }> {
    let rootFolderId: string | undefined;
    if (rootFolderPath !== undefined && rootFolderPath !== '') {
      const { rows: [rf] } = await db.query<{ id: string }>(
        `select id from root_folder where (path = $1 or rtrim(path, '/') = nullif(rtrim($1, '/'), '')) and kind = $2 limit 1`,
        [rootFolderPath, kind],
      );
      if (!rf) return { error: `Unknown ${kind} rootFolderPath: ${rootFolderPath}`, statusCode: 400 };
      rootFolderId = rf.id;
    }
    let targetId: string | undefined;
    if (qualityProfileId !== undefined) {
      const { rows } = await db.query<{ id: string }>(`select id from quality_target`);
      const hits = rows.filter((r) => stableArrId(r.id) === qualityProfileId);
      if (!hits.length) return { error: `Unknown qualityProfileId: ${qualityProfileId}`, statusCode: 400 };
      if (hits.length > 1) return { error: `Ambiguous qualityProfileId: ${qualityProfileId}`, statusCode: 409 };
      targetId = hits[0]!.id;
    }
    return { rootFolderId, targetId };
  }

  async function defaultQualityProfileId(): Promise<number> {
    const { rows: [def] } = await db.query<{ id: string }>(`select id from quality_target where is_default order by name limit 1`);
    return def ? stableArrId(def.id) : 1;
  }

  // ---------- Radarr /movie ----------
  async function loadRadarrMovies(tmdbIdFilter?: number) {
    const [defaultProfileId, { rows }] = await Promise.all([
      defaultQualityProfileId(),
      db.query<{
        id: string; title: string; year: number | null; monitored: boolean; path: string | null; added_at: string;
        target_id: string | null; root_path: string | null; tmdb_id: string | null; imdb_id: string | null;
        overview: string | null; poster: string | null; backdrop: string | null;
        file_count: number; size_on_disk: string;
      }>(
        `select w.id, w.title, w.year, w.monitored, w.path, w.added_at, w.target_id,
                rf.path as root_path,
                xt.value as tmdb_id, xi.value as imdb_id,
                s.payload->>'overview' as overview,
                s.payload->>'poster_path' as poster,
                s.payload->>'backdrop_path' as backdrop,
                (select count(*)::int from file f where f.work_id = w.id) as file_count,
                coalesce((select sum(f.size)::text from file f where f.work_id = w.id), '0') as size_on_disk
         from work w
         left join root_folder rf on rf.id = w.root_folder_id
         left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
         left join external_id xi on xi.work_id = w.id and xi.provider = 'imdb' and xi.status = 'current'
         left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
         where w.added_at is not null and w.kind = 'movie' and w.status = 'active'
           and ($1::text is null or xt.value = $1)
         order by w.title asc`,
        [tmdbIdFilter ? String(tmdbIdFilter) : null],
      ),
    ]);
    return rows.map((r) => ({
      id: stableArrId(r.id),
      museId: r.id,
      title: r.title,
      sortTitle: sortTitle(r.title),
      sizeOnDisk: Number(r.size_on_disk),
      status: 'released',
      overview: r.overview ?? '',
      year: r.year ?? 0,
      hasFile: r.file_count > 0,
      isAvailable: true,
      path: r.path ?? '',
      rootFolderPath: r.root_path ?? '',
      monitored: r.monitored,
      tmdbId: r.tmdb_id ? Number(r.tmdb_id) : 0,
      imdbId: r.imdb_id ?? '',
      qualityProfileId: r.target_id ? stableArrId(r.target_id) : defaultProfileId,
      added: r.added_at,
      images: tmdbImages(r.poster, r.backdrop),
    }));
  }

  app.get<{ Querystring: { tmdbId?: string } }>('/api/compat/radarr/api/v3/movie', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const tmdbId = req.query.tmdbId ? Number(req.query.tmdbId) : undefined;
    return loadRadarrMovies(Number.isFinite(tmdbId) ? tmdbId : undefined);
  });

  app.post<{ Body: { tmdbId: number; monitored?: boolean; rootFolderPath?: string; qualityProfileId?: number; addOptions?: { searchForMovie?: boolean } } }>(
    '/api/compat/radarr/api/v3/movie',
    {
      schema: {
        body: {
          type: 'object',
          required: ['tmdbId'],
          properties: {
            tmdbId: { type: 'integer', minimum: 1 },
            monitored: { type: 'boolean' },
            rootFolderPath: { type: 'string' },
            qualityProfileId: { type: 'integer' },
            addOptions: { type: 'object', properties: { searchForMovie: { type: 'boolean' } } },
          },
        },
      },
    },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      if (!tmdb) return reply.code(503).send({ error: 'TMDB key not configured' });
      const routing = await resolveCompatRouting('movie', req.body.rootFolderPath, req.body.qualityProfileId);
      if (routing.error) return reply.code(routing.statusCode ?? 400).send({ error: routing.error });
      const monitored = req.body.monitored !== false;
      const added = await addToLibrary(db, tmdb, 'movie', req.body.tmdbId, {
        targetId: routing.targetId,
        rootFolderId: routing.rootFolderId,
        monitored,
        search: Boolean(req.body.addOptions?.searchForMovie) && monitored,
      } as Parameters<typeof addToLibrary>[4]);
      await logActivity(db, { kind: 'library', workId: added.id, message: `Added ${added.title} via Radarr v3 bridge` });
      const [movie] = await loadRadarrMovies(req.body.tmdbId);
      return reply.code(201).send(movie ?? { id: stableArrId(added.id), title: added.title, tmdbId: req.body.tmdbId });
    },
  );

  // ---------- Sonarr /series ----------
  async function loadSonarrSeries(filter?: { tvdbId?: number; tmdbId?: number }) {
    const [defaultProfileId, { rows }] = await Promise.all([
      defaultQualityProfileId(),
      db.query<{
        id: string; title: string; year: number | null; monitored: boolean; path: string | null; added_at: string;
        target_id: string | null; root_path: string | null; tmdb_id: string | null; tvdb_id: string | null; imdb_id: string | null;
        overview: string | null; poster: string | null; backdrop: string | null;
        season_count: number; total_eps: number; have_eps: number; size_on_disk: string;
      }>(
        `select w.id, w.title, w.year, w.monitored, w.path, w.added_at, w.target_id,
                rf.path as root_path,
                xt.value as tmdb_id, xv.value as tvdb_id, xi.value as imdb_id,
                s.payload->>'overview' as overview,
                s.payload->>'poster_path' as poster,
                s.payload->>'backdrop_path' as backdrop,
                (select count(distinct (u.numbering->'aired'->>'season'))::int from unit u where u.work_id = w.id and u.kind = 'episode' and coalesce((u.numbering->'aired'->>'season')::int, 0) > 0) as season_count,
                (select count(*)::int from unit u where u.work_id = w.id and u.kind = 'episode') as total_eps,
                (select count(*)::int from unit u where u.work_id = w.id and u.kind = 'episode' and exists (select 1 from file f where f.work_id = w.id and u.id = any (f.unit_ids))) as have_eps,
                coalesce((select sum(f.size)::text from file f where f.work_id = w.id), '0') as size_on_disk
         from work w
         left join root_folder rf on rf.id = w.root_folder_id
         left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
         left join external_id xv on xv.work_id = w.id and xv.provider = 'tvdb' and xv.status = 'current'
         left join external_id xi on xi.work_id = w.id and xi.provider = 'imdb' and xi.status = 'current'
         left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
         where w.added_at is not null and w.kind = 'series' and w.status = 'active'
           and ($1::text is null or xv.value = $1)
           and ($2::text is null or xt.value = $2)
         order by w.title asc`,
        [filter?.tvdbId ? String(filter.tvdbId) : null, filter?.tmdbId ? String(filter.tmdbId) : null],
      ),
    ]);
    return rows.map((r) => ({
      id: stableArrId(r.id),
      museId: r.id,
      title: r.title,
      sortTitle: sortTitle(r.title),
      status: 'continuing',
      overview: r.overview ?? '',
      year: r.year ?? 0,
      path: r.path ?? '',
      rootFolderPath: r.root_path ?? '',
      monitored: r.monitored,
      tvdbId: r.tvdb_id ? Number(r.tvdb_id) : 0,
      tmdbId: r.tmdb_id ? Number(r.tmdb_id) : 0,
      imdbId: r.imdb_id ?? '',
      qualityProfileId: r.target_id ? stableArrId(r.target_id) : defaultProfileId,
      added: r.added_at,
      images: tmdbImages(r.poster, r.backdrop),
      statistics: {
        seasonCount: r.season_count,
        episodeFileCount: r.have_eps,
        episodeCount: r.total_eps,
        totalEpisodeCount: r.total_eps,
        sizeOnDisk: Number(r.size_on_disk),
        percentOfEpisodes: r.total_eps > 0 ? Math.round((r.have_eps / r.total_eps) * 100) : 0,
      },
    }));
  }

  app.get<{ Querystring: { tvdbId?: string; tmdbId?: string } }>('/api/compat/sonarr/api/v3/series', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const tvdbId = req.query.tvdbId ? Number(req.query.tvdbId) : undefined;
    const tmdbId = req.query.tmdbId ? Number(req.query.tmdbId) : undefined;
    return loadSonarrSeries({
      tvdbId: Number.isFinite(tvdbId) ? tvdbId : undefined,
      tmdbId: Number.isFinite(tmdbId) ? tmdbId : undefined,
    });
  });

  app.post<{ Body: { tvdbId?: number; tmdbId?: number; monitored?: boolean; rootFolderPath?: string; qualityProfileId?: number; addOptions?: { searchForMissingEpisodes?: boolean } } }>(
    '/api/compat/sonarr/api/v3/series',
    {
      schema: {
        body: {
          type: 'object',
          properties: {
            tvdbId: { type: 'integer', minimum: 1 },
            tmdbId: { type: 'integer', minimum: 1 },
            monitored: { type: 'boolean' },
            rootFolderPath: { type: 'string' },
            qualityProfileId: { type: 'integer' },
            addOptions: { type: 'object', properties: { searchForMissingEpisodes: { type: 'boolean' } } },
          },
        },
      },
    },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      if (!tmdb) return reply.code(503).send({ error: 'TMDB key not configured' });
      const routing = await resolveCompatRouting('series', req.body.rootFolderPath, req.body.qualityProfileId);
      if (routing.error) return reply.code(routing.statusCode ?? 400).send({ error: routing.error });
      let resolvedTmdbId = req.body.tmdbId;
      if (!resolvedTmdbId && req.body.tvdbId) {
        const found = await tmdb.get<{ tv_results?: { id: number }[] }>(`/find/${req.body.tvdbId}`, { external_source: 'tvdb_id' });
        resolvedTmdbId = found?.tv_results?.[0]?.id;
      }
      if (!resolvedTmdbId) return reply.code(400).send({ error: 'Provide tmdbId or a resolvable tvdbId' });
      const monitored = req.body.monitored !== false;
      const added = await addToLibrary(db, tmdb, 'tv', resolvedTmdbId, {
        targetId: routing.targetId,
        rootFolderId: routing.rootFolderId,
        monitored,
        search: false,
        searchAfterSync: Boolean(req.body.addOptions?.searchForMissingEpisodes) && monitored,
      } as Parameters<typeof addToLibrary>[4]);
      await logActivity(db, { kind: 'library', workId: added.id, message: `Added ${added.title} via Sonarr v3 bridge` });
      const [series] = await loadSonarrSeries({ tmdbId: resolvedTmdbId });
      return reply.code(201).send(series ?? { id: stableArrId(added.id), title: added.title, tmdbId: resolvedTmdbId });
    },
  );
}
