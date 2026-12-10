// Seeding, Ratio & Cross-Seed Manager (qbit_manage + cross-seed lite):
// per-indexer seed ratio/time enforcement, orphaned & unregistered torrent detector, and one-click cross-seed search.
import { basename } from 'node:path';
import type { IndexerRelease, QueueItem } from '@muse/acquire';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { activeIndexers, clientFor, indexerFor, type IntegrationRow } from './acquire.ts';
import { can } from './auth.ts';
import { INDEXER_OPTIONS, type IndexerOptions } from './config.ts';
import { logActivity } from './jobs.ts';

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const UNREGISTERED_PATTERN = /unregistered|not found|not registered|deleted|dead torrent|invalid passkey|banned|truncated/i;

function indexerOpts(row: { options?: Record<string, unknown> }): IndexerOptions {
  return { ...INDEXER_OPTIONS, ...(row.options ?? {}) };
}

/**
 * Evaluates all completed/imported torrent grabs against their indexer's seedRatioLimit and seedTimeMinutes.
 * Removes torrents whose ratio OR seed-time goal is met (keeping library hardlinks intact).
 */
export async function enforceSeedingGoals(db: pg.Pool, f?: typeof fetch): Promise<{
  checked: number;
  removed: number;
  skipped: number;
  removedItems: { clientName: string; name: string; ratio: number | null; seedingMinutes: number; reason: string }[];
  errors: string[];
}> {
  const [clientsRes, indexersRes, grabsRes] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled`),
    db.query<{ name: string; options: Record<string, unknown> }>(`select name, options from indexer`),
    db.query<{ id: string; work_id: string; client_id: string; client_item_id: string; release: IndexerRelease }>(
      `select id, work_id, client_id, client_item_id, release from grab
       where status = 'imported' and client_id is not null and client_item_id is not null`,
    ),
  ]);

  const byIndexer = new Map(indexersRes.rows.map((i) => [i.name, indexerOpts(i)]));
  const grabsByClient = new Map<string, Map<string, typeof grabsRes.rows[number]>>();
  for (const g of grabsRes.rows) {
    let m = grabsByClient.get(g.client_id);
    if (!m) { m = new Map(); grabsByClient.set(g.client_id, m); }
    m.set(g.client_item_id.toLowerCase(), g);
  }

  let checked = 0, removed = 0, skipped = 0;
  const removedItems: { clientName: string; name: string; ratio: number | null; seedingMinutes: number; reason: string }[] = [];
  const errors: string[] = [];

  for (const row of clientsRes.rows) {
    const client = clientFor(row, f);
    if (client.protocol !== 'torrent') continue;
    const grabs = grabsByClient.get(row.id);
    if (!grabs?.size) continue;

    let items: QueueItem[];
    try {
      items = await client.list();
    } catch (err) {
      errors.push(`${row.name}: ${(err as Error).message}`);
      continue;
    }

    for (const item of items) {
      const grabRow = grabs.get(item.id.toLowerCase());
      if (!grabRow) continue;
      if (item.state !== 'seeding' && item.state !== 'completed' && item.state !== 'paused') continue;
      checked++;

      const opts = byIndexer.get(grabRow.release?.indexer ?? '') ?? INDEXER_OPTIONS;
      const ratioLimit = Number(opts.seedRatioLimit ?? 0);
      const timeLimitMin = Number(opts.seedTimeMinutes ?? 0);
      if (ratioLimit <= 0 && timeLimitMin <= 0) {
        skipped++;
        continue;
      }

      const ratio = item.ratio ?? 0;
      const seedingMinutes = Math.floor((item.seedingSeconds ?? 0) / 60);
      const metRatio = ratioLimit > 0 && ratio >= ratioLimit;
      const metTime = timeLimitMin > 0 && seedingMinutes >= timeLimitMin;

      if (!metRatio && !metTime) {
        skipped++;
        continue;
      }

      const reason = metRatio
        ? `ratio ${ratio.toFixed(2)} reached ${ratioLimit}`
        : `seeded ${seedingMinutes}m (goal ${timeLimitMin}m)`;

      try {
        await client.remove(item.id, true);
        removed++;
        removedItems.push({ clientName: row.name, name: item.name, ratio: item.ratio ?? null, seedingMinutes, reason });
        await logActivity(db, {
          kind: 'seeding',
          workId: grabRow.work_id,
          message: `Removed finished seed “${item.name}” from ${row.name} (${reason})`,
        });
      } catch (err) {
        errors.push(`${row.name}/${item.name}: ${(err as Error).message}`);
      }
    }
  }

  return { checked, removed, skipped, removedItems, errors };
}

export type AuditedTorrent = {
  clientId: string;
  clientName: string;
  hash: string;
  name: string;
  sizeBytes: number;
  state: QueueItem['state'];
  ratio: number | null;
  seedingMinutes: number;
  category: string | null;
  savePath: string | null;
  workId: string | null;
  workTitle: string | null;
  indexer: string | null;
  issue: 'tracker-error' | 'orphaned' | null;
  issueDetail: string | null;
};

/** Inspects every enabled torrent client for orphaned torrents and unregistered/failing trackers. */
export async function auditTorrents(db: pg.Pool, f?: typeof fetch) {
  const [clientsRes, grabsRes, filesRes] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by name`),
    db.query<{ client_id: string; client_item_id: string; work_id: string; work_title: string; indexer: string | null }>(
      `select g.client_id, g.client_item_id, g.work_id, w.title as work_title, g.release->>'indexer' as indexer
       from grab g join work w on w.id = g.work_id where g.client_item_id is not null`,
    ),
    db.query<{ work_id: string; path: string; size: string; release_title: string | null }>(
      `select work_id, path, size::text, release_title from file`,
    ),
  ]);

  const grabMap = new Map<string, { workId: string; workTitle: string; indexer: string | null }>();
  for (const g of grabsRes.rows) {
    grabMap.set(`${g.client_id}:${g.client_item_id.toLowerCase()}`, {
      workId: g.work_id,
      workTitle: g.work_title,
      indexer: g.indexer,
    });
  }

  const fileSizes = new Set<number>();
  const fileNames = new Set<string>();
  for (const file of filesRes.rows) {
    const sz = Number(file.size);
    if (sz > 0) fileSizes.add(sz);
    fileNames.add(normName(basename(file.path)));
    if (file.release_title) fileNames.add(normName(file.release_title));
  }

  const clients: { id: string; name: string; implementation: string; ok: boolean; error?: string }[] = [];
  const torrents: AuditedTorrent[] = [];

  for (const row of clientsRes.rows) {
    const client = clientFor(row, f);
    if (client.protocol !== 'torrent') continue;

    let items: QueueItem[];
    try {
      items = await client.list();
      clients.push({ id: row.id, name: row.name, implementation: row.implementation, ok: true });
    } catch (err) {
      clients.push({ id: row.id, name: row.name, implementation: row.implementation, ok: false, error: (err as Error).message });
      continue;
    }

    let trackerProbes = 0;
    for (const item of items) {
      const grabHit = grabMap.get(`${row.id}:${item.id.toLowerCase()}`);
      const nameNorm = normName(item.name);
      const matchesLibraryFile = Boolean(grabHit) || fileNames.has(nameNorm) || (item.sizeBytes > 0 && fileSizes.has(item.sizeBytes));

      let trackerErr = item.trackerError ?? null;
      if (!trackerErr && client.trackers && trackerProbes < 50 && (item.state === 'seeding' || item.state === 'stalled' || item.state === 'completed' || item.state === 'failed')) {
        trackerProbes++;
        const tr = await client.trackers(item.id).catch(() => []);
        if (tr.length > 0 && tr.every((t) => !t.working)) {
          const msg = tr.find((t) => t.message && UNREGISTERED_PATTERN.test(t.message))?.message
            ?? tr.find((t) => t.message)?.message
            ?? 'Tracker not responding / unregistered';
          trackerErr = msg;
        }
      }

      const isActiveDownload = item.state === 'downloading' || item.state === 'queued';
      const issue: AuditedTorrent['issue'] = trackerErr
        ? 'tracker-error'
        : (!matchesLibraryFile && !isActiveDownload ? 'orphaned' : null);

      torrents.push({
        clientId: row.id,
        clientName: row.name,
        hash: item.id,
        name: item.name,
        sizeBytes: item.sizeBytes,
        state: item.state,
        ratio: item.ratio ?? null,
        seedingMinutes: Math.floor((item.seedingSeconds ?? 0) / 60),
        category: item.category ?? null,
        savePath: item.savePath ?? null,
        workId: grabHit?.workId ?? null,
        workTitle: grabHit?.workTitle ?? null,
        indexer: grabHit?.indexer ?? null,
        issue,
        issueDetail: trackerErr ?? (issue === 'orphaned' ? 'Not linked to any Muse 360 download or library file' : null),
      });
    }
  }

  const orphaned = torrents.filter((t) => t.issue === 'orphaned');
  const trackerErrors = torrents.filter((t) => t.issue === 'tracker-error');
  const reclaimableBytes = [...orphaned, ...trackerErrors].reduce((sum, t) => sum + t.sizeBytes, 0);

  return {
    clients,
    torrents,
    summary: {
      total: torrents.length,
      seeding: torrents.filter((t) => t.state === 'seeding').length,
      orphaned: orphaned.length,
      trackerErrors: trackerErrors.length,
      reclaimableBytes,
    },
  };
}

export type CrossSeedMatch = {
  release: IndexerRelease;
  matchKind: 'exact-size' | 'near-size' | 'release-name';
  sizeDeltaBytes: number;
  sizeDeltaPct: number;
};

/** Searches enabled Torznab indexers for cross-seed matches against an existing library title's file size / release name. */
export async function findCrossSeeds(db: pg.Pool, workId: string, f?: typeof fetch): Promise<{
  work: { id: string; title: string; year: number | null; kind: string };
  file: { id: string; path: string; sizeBytes: number; releaseTitle: string | null };
  searchedIndexers: number;
  matches: CrossSeedMatch[];
}> {
  const { rows: [work] } = await db.query<{
    id: string; title: string; year: number | null; kind: string; imdb: string | null; tvdb: string | null;
  }>(
    `select w.id, w.title, w.year, w.kind,
            (select value from external_id where work_id = w.id and provider = 'imdb' and status = 'current' limit 1) as imdb,
            (select value from external_id where work_id = w.id and provider = 'tvdb' and status = 'current' limit 1) as tvdb
     from work w where w.id = $1`,
    [workId],
  );
  if (!work) throw Object.assign(new Error('Work not found'), { statusCode: 404 });

  const { rows: [file] } = await db.query<{ id: string; path: string; size: string; release_title: string | null }>(
    `select id, path, size::text, release_title from file where work_id = $1 order by size desc limit 1`,
    [workId],
  );
  if (!file) throw Object.assign(new Error('This title has no library file to cross-seed'), { statusCode: 400 });

  const fileSize = Number(file.size);
  const { rows: grabbed } = await db.query<{ indexer: string | null }>(
    `select distinct release->>'indexer' as indexer from grab where work_id = $1`,
    [workId],
  );
  const existingIndexers = new Set(grabbed.map((g) => g.indexer).filter(Boolean));

  const indexers = (await activeIndexers(db, 'interactive')).filter((i) => i.implementation === 'torznab');
  const query = work.kind === 'movie'
    ? { type: 'movie' as const, q: work.year ? `${work.title} ${work.year}` : work.title, imdbId: work.imdb ?? undefined }
    : work.kind === 'series'
      ? { type: 'tvsearch' as const, q: work.title, tvdbId: work.tvdb ? Number(work.tvdb) : undefined }
      : { type: 'music' as const, q: work.title };

  const localNorm = normName(file.release_title || basename(file.path).replace(/\.[^.]+$/, ''));
  const matches: CrossSeedMatch[] = [];
  let searchedIndexers = 0;

  for (const ix of indexers) {
    if (existingIndexers.has(ix.name) && indexers.length > 1) continue;
    searchedIndexers++;
    const releases = await indexerFor(ix, f).search(query).catch(() => [] as IndexerRelease[]);
    for (const rel of releases) {
      if (rel.protocol !== 'torrent') continue;
      const relSize = rel.sizeBytes ?? 0;
      const delta = fileSize > 0 && relSize > 0 ? Math.abs(relSize - fileSize) : Number.POSITIVE_INFINITY;
      const deltaPct = fileSize > 0 && Number.isFinite(delta) ? (delta / fileSize) * 100 : 100;
      const relNorm = normName(rel.title);

      let matchKind: CrossSeedMatch['matchKind'] | null = null;
      if (fileSize > 0 && relSize > 0 && delta <= 4096) {
        matchKind = 'exact-size';
      } else if (fileSize > 0 && relSize > 0 && deltaPct <= 0.5) {
        matchKind = 'near-size';
      } else if (localNorm.length >= 12 && relNorm === localNorm) {
        matchKind = 'release-name';
      }

      if (matchKind) {
        matches.push({
          release: rel,
          matchKind,
          sizeDeltaBytes: Number.isFinite(delta) ? delta : 0,
          sizeDeltaPct: Number.isFinite(deltaPct) ? Number(deltaPct.toFixed(3)) : 0,
        });
      }
    }
  }

  matches.sort((a, b) => a.sizeDeltaBytes - b.sizeDeltaBytes);
  return {
    work: { id: work.id, title: work.title, year: work.year, kind: work.kind },
    file: { id: file.id, path: file.path, sizeBytes: fileSize, releaseTitle: file.release_title },
    searchedIndexers,
    matches: matches.slice(0, 30),
  };
}

export function seedingRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (req.user && !can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can manage seeding and cross-seeds' });
      return false;
    }
    return true;
  };

  app.get('/api/seeding/audit', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return auditTorrents(db, f);
  });

  app.post('/api/seeding/enforce', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return enforceSeedingGoals(db, f);
  });

  app.delete<{ Params: { clientId: string; hash: string }; Querystring: { deleteData?: string } }>(
    '/api/seeding/torrents/:clientId/:hash',
    {
      schema: {
        params: { type: 'object', properties: { clientId: { type: 'string', format: 'uuid' }, hash: { type: 'string', minLength: 4, maxLength: 128 } } },
      },
    },
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const { rows: [row] } = await db.query<IntegrationRow>(
        `select id, name, implementation, settings, options, enabled, category from download_client where id = $1`,
        [req.params.clientId],
      );
      if (!row) return reply.code(404).send({ error: 'Download client not found' });
      const deleteData = req.query.deleteData === 'true';
      await clientFor(row, f).remove(req.params.hash, deleteData);
      await logActivity(db, {
        kind: 'seeding',
        message: `Removed torrent ${req.params.hash.slice(0, 12)} from ${row.name}${deleteData ? ' (with data)' : ' (kept data)'}`,
      });
      return { ok: true, deleteData };
    },
  );

  app.post<{ Body: { workId: string } }>('/api/seeding/cross-seed/search', {
    schema: { body: { type: 'object', required: ['workId'], additionalProperties: false, properties: { workId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return findCrossSeeds(db, req.body.workId, f);
  });

  app.post<{ Body: { downloadUrl: string; title: string; clientId?: string; savePath?: string } }>('/api/seeding/cross-seed/add', {
    schema: {
      body: {
        type: 'object',
        required: ['downloadUrl', 'title'],
        additionalProperties: false,
        properties: {
          downloadUrl: { type: 'string', minLength: 1, maxLength: 2000 },
          title: { type: 'string', minLength: 1, maxLength: 500 },
          clientId: { type: 'string', format: 'uuid' },
          savePath: { type: 'string', maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { rows } = await db.query<IntegrationRow>(
      req.body.clientId
        ? `select id, name, implementation, settings, options, enabled, category from download_client where id = $1`
        : `select id, name, implementation, settings, options, enabled, category from download_client where enabled order by created_at`,
      req.body.clientId ? [req.body.clientId] : [],
    );
    const target = rows.find((r) => clientFor(r, f).protocol === 'torrent');
    if (!target) return reply.code(400).send({ error: 'No enabled torrent download client configured' });
    const res = await clientFor(target, f).add({
      url: req.body.downloadUrl,
      category: target.category ?? 'muse-cross-seed',
      savePath: req.body.savePath,
      paused: true,
    });
    await logActivity(db, { kind: 'seeding', message: `Added cross-seed “${req.body.title}” paused to ${target.name} for data verification` });
    return reply.code(201).send({ ok: true, id: res.id, clientName: target.name, paused: true });
  });
}
