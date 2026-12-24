// Seeding, Ratio & Cross-Seed Manager (qbit_manage + cross-seed lite):
// per-indexer seed ratio/time enforcement, orphaned & unregistered torrent detector, and one-click cross-seed search.
import { access, link, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { IndexerRelease, QueueItem } from '@muse/acquire';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { activeIndexers, canSafelyDeleteDownloadData, clientFor, removeFromClient, indexerFor, indexerOptions, mapPath, pathMappings, type IntegrationRow, type PathMapping } from './acquire.ts';
import { can } from './auth.ts';
import { INDEXER_OPTIONS, type IndexerOptions } from './config.ts';
import { evaluateHitAndRun, recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { logActivity } from './jobs.ts';

export { evaluateHitAndRun };

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const trimSlash = (p: string) => p.replace(/[\\/]+$/, '');
const normPath = (p: string) => trimSlash(resolve(p)).replace(/\\/g, '/');

/** Inverse of mapPath: translates a local Muse path into the client's remote path when a mapping matches. */
function remotePathMatch(mappings: PathMapping[], clientId: string, local: string): { remote: string; matched: boolean } {
  const normLocal = trimSlash(local);
  const hit = mappings
    .filter((m) => !m.clientId || m.clientId === clientId)
    .filter((m) => {
      const base = trimSlash(m.local);
      return normLocal === base || normLocal.startsWith(base + '/');
    })
    .sort((a, b) => b.local.length - a.local.length)[0];
  if (!hit) return { remote: local, matched: false };
  const tail = local.slice(trimSlash(hit.local).length);
  const isWin = hit.remote.includes('\\');
  return { remote: `${trimSlash(hit.remote)}${isWin ? tail.replace(/\//g, '\\') : tail}`, matched: true };
}

function remotePathFor(mappings: PathMapping[], clientId: string, local: string): string {
  return remotePathMatch(mappings, clientId, local).remote;
}

/**
 * Returns true ONLY when the torrent's download path is confirmed to be distinct from every library file path
 * for this work (so removing client data cannot delete an in-place imported library file).
 */
function canSafelyDeleteTorrentData(
  mappings: PathMapping[],
  clientId: string,
  item: QueueItem,
  libraryFilePaths: string[],
): boolean {
  return canSafelyDeleteDownloadData(mappings, clientId, item, libraryFilePaths);
}

const UNREGISTERED_PATTERN = /unregistered|not found|not registered|deleted|dead torrent|invalid passkey|banned|truncated/i;

function indexerOpts(row: { options?: Record<string, unknown> }): IndexerOptions {
  return { ...INDEXER_OPTIONS, ...(row.options ?? {}) };
}

type IndexerLookup = {
  byId: Map<string, { name: string; opts: IndexerOptions }>;
  byName: Map<string, IndexerOptions>;
};

function buildIndexerLookup(rows: { id: string; name: string; options: Record<string, unknown> }[]): IndexerLookup {
  const byId = new Map<string, { name: string; opts: IndexerOptions }>();
  const byName = new Map<string, IndexerOptions>();
  for (const row of rows) {
    const opts = indexerOpts(row);
    byId.set(row.id, { name: row.name, opts });
    byName.set(row.name, opts);
  }
  return { byId, byName };
}

function lookupIndexerOpts(
  lookup: IndexerLookup,
  release?: (Partial<IndexerRelease> & { indexerId?: string | null }) | null,
): IndexerOptions {
  const id = release?.indexerId;
  const base = (id && lookup.byId.has(id) ? lookup.byId.get(id)!.opts : undefined)
    ?? (release?.indexer && lookup.byName.has(release.indexer) ? lookup.byName.get(release.indexer)! : undefined)
    ?? INDEXER_OPTIONS;
  const relRatio = Number(release?.minimumRatio ?? 0);
  const relTime = Number(release?.minimumSeedTimeMinutes ?? 0);
  if (relRatio <= 0 && relTime <= 0) return base;
  return {
    ...base,
    minSeedRatio: Math.max(Number(base.minSeedRatio ?? 0), relRatio),
    minSeedTimeMinutes: Math.max(Number(base.minSeedTimeMinutes ?? 0), relTime),
  };
}

/** Returns the set of workIds that currently have an actively seeding torrent protected by Hit-and-Run rules. */
export async function hitAndRunProtectedWorkIds(db: pg.Pool, workIds: string[], f?: typeof fetch): Promise<Set<string>> {
  const out = new Set<string>();
  if (!workIds.length) return out;
  const [clientsRes, indexersRes, grabsRes] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client`),
    db.query<{ id: string; name: string; options: Record<string, unknown> }>(`select id, name, options from indexer`),
    db.query<{ work_id: string; client_id: string; client_item_id: string; release: IndexerRelease & { indexerId?: string } }>(
      `select work_id, client_id, client_item_id, release from grab
       where work_id = any ($1::uuid[]) and client_id is not null and client_item_id is not null and status in ('grabbed', 'downloading', 'importing', 'imported')`,
      [workIds],
    ),
  ]);
  if (!grabsRes.rows.length) return out;

  const lookup = buildIndexerLookup(indexersRes.rows);
  const relevantGrabs = grabsRes.rows.filter((g) => {
    const o = lookupIndexerOpts(lookup, g.release);
    return Number(o.minSeedRatio ?? 0) > 0 || Number(o.minSeedTimeMinutes ?? 0) > 0;
  });
  if (!relevantGrabs.length) return out;

  const grabsByClient = new Map<string, Map<string, (typeof relevantGrabs[number])[]>>();
  for (const g of relevantGrabs) {
    let m = grabsByClient.get(g.client_id);
    if (!m) { m = new Map(); grabsByClient.set(g.client_id, m); }
    const key = g.client_item_id.toLowerCase();
    const list = m.get(key) ?? [];
    list.push(g);
    m.set(key, list);
  }

  for (const row of clientsRes.rows) {
    const clientGrabs = grabsByClient.get(row.id);
    if (!clientGrabs?.size) continue;
    const client = clientFor(row, f);
    if (client.protocol !== 'torrent') continue;
    const items = await client.list().catch(() => null);
    if (!items) {
      // Fail-safe: if the torrent client is temporarily unreachable, protect works with active H&R obligations from deletion.
      for (const list of clientGrabs.values()) for (const g of list) out.add(g.work_id);
      continue;
    }
    for (const item of items) {
      const list = clientGrabs.get(item.id.toLowerCase());
      if (!list) continue;
      for (const g of list) {
        const o = lookupIndexerOpts(lookup, g.release);
        const seedingMinutes = item.seedingSeconds !== undefined ? Math.floor(item.seedingSeconds / 60) : 0;
        const hnr = evaluateHitAndRun(item.ratio, seedingMinutes, o);
        if (hnr.protected) out.add(g.work_id);
      }
    }
  }
  return out;
}

/**
 * Evaluates all completed/imported torrent grabs against their indexer's seedRatioLimit and seedTimeMinutes.
 * Removes torrents whose ratio OR seed-time goal is met (keeping library hardlinks intact).
 */
export async function enforceSeedingGoals(db: pg.Pool, f?: typeof fetch): Promise<{
  checked: number;
  removed: number;
  skipped: number;
  removedItems: { clientName: string; name: string; ratio: number | null; seedingMinutes: number | null; reason: string }[];
  warnings: string[];
  errors: string[];
}> {
  const [clientsRes, indexersRes, grabsRes, filesRes, rootsRes, mappings] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled`),
    db.query<{ id: string; name: string; options: Record<string, unknown> }>(`select id, name, options from indexer`),
    db.query<{ id: string; work_id: string; client_id: string; client_item_id: string; release: IndexerRelease & { indexerId?: string } }>(
      `select id, work_id, client_id, client_item_id, release from grab
       where status = 'imported' and client_id is not null and client_item_id is not null`,
    ),
    db.query<{ work_id: string; path: string }>(`select work_id, path from file`),
    db.query<{ path: string }>(`select path from root_folder`),
    pathMappings(db),
  ]);

  const allLibraryPaths = [...filesRes.rows.map((f) => f.path), ...rootsRes.rows.map((r) => r.path)];

  const lookup = buildIndexerLookup(indexersRes.rows);
  const grabsByClient = new Map<string, Map<string, typeof grabsRes.rows[number]>>();
  for (const g of grabsRes.rows) {
    let m = grabsByClient.get(g.client_id);
    if (!m) { m = new Map(); grabsByClient.set(g.client_id, m); }
    m.set(g.client_item_id.toLowerCase(), g);
  }

  let checked = 0, removed = 0, skipped = 0;
  const removedItems: { clientName: string; name: string; ratio: number | null; seedingMinutes: number | null; reason: string }[] = [];
  const warnings: string[] = [];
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

      const opts = lookupIndexerOpts(lookup, grabRow.release);
      const ratioLimit = Number(opts.seedRatioLimit ?? 0);
      const timeLimitMin = Number(opts.seedTimeMinutes ?? 0);
      if (ratioLimit <= 0 && timeLimitMin <= 0) {
        skipped++;
        continue;
      }

      const ratio = item.ratio ?? 0;
      const seedingMinutes = item.seedingSeconds !== undefined ? Math.floor(item.seedingSeconds / 60) : null;
      const hnr = evaluateHitAndRun(ratio, seedingMinutes ?? 0, opts);
      if (hnr.protected) {
        skipped++;
        continue;
      }
      const metRatio = ratioLimit > 0 && ratio >= ratioLimit;
      const metTime = timeLimitMin > 0 && seedingMinutes !== null && seedingMinutes >= timeLimitMin;

      if (!metRatio && !metTime) {
        if (timeLimitMin > 0 && seedingMinutes === null) {
          warnings.push(`${row.name}/${item.name}: seed time goal (${timeLimitMin}m) skipped because ${row.implementation} did not report active seeding duration`);
        }
        skipped++;
        continue;
      }

      const reason = metRatio
        ? `ratio ${ratio.toFixed(2)} reached ${ratioLimit}`
        : `seeded ${seedingMinutes}m (goal ${timeLimitMin}m)`;

      try {
        const deleteData = canSafelyDeleteTorrentData(mappings, row.id, item, allLibraryPaths);
        await removeFromClient(db, client, row, item.id, deleteData, item, mappings);
        removed++;
        removedItems.push({ clientName: row.name, name: item.name, ratio: item.ratio ?? null, seedingMinutes, reason });
        await logActivity(db, {
          kind: 'seeding',
          workId: grabRow.work_id,
          message: `Removed finished seed “${item.name}” from ${row.name} (${reason}${deleteData ? '' : ', kept data'})`,
        });
      } catch (err) {
        errors.push(`${row.name}/${item.name}: ${(err as Error).message}`);
      }
    }
  }

  return { checked, removed, skipped, removedItems, warnings, errors };
}

export type AuditedTorrent = {
  clientId: string;
  clientName: string;
  hash: string;
  name: string;
  sizeBytes: number;
  state: QueueItem['state'];
  ratio: number | null;
  seedingMinutes: number | null;
  category: string | null;
  savePath: string | null;
  workId: string | null;
  workTitle: string | null;
  indexer: string | null;
  hnrProtected: boolean;
  hnrRemainingMinutes: number;
  hnrRemainingRatio: number;
  issue: 'tracker-error' | 'orphaned' | null;
  issueDetail: string | null;
};

/** Inspects every enabled torrent client for orphaned torrents, unregistered trackers, and active H&R obligations. */
export async function auditTorrents(db: pg.Pool, f?: typeof fetch) {
  const [clientsRes, indexersRes, grabsRes, filesRes] = await Promise.all([
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by name`),
    db.query<{ id: string; name: string; options: Record<string, unknown> }>(`select id, name, options from indexer`),
    db.query<{
      client_id: string;
      client_item_id: string;
      work_id: string;
      work_title: string;
      release: (Partial<IndexerRelease> & { indexerId?: string | null }) | null;
    }>(
      `select g.client_id, g.client_item_id, g.work_id, w.title as work_title, g.release
       from grab g join work w on w.id = g.work_id where g.client_item_id is not null`,
    ),
    db.query<{ work_id: string; path: string; size: string; release_title: string | null }>(
      `select work_id, path, size::text, release_title from file`,
    ),
  ]);
  const lookup = buildIndexerLookup(indexersRes.rows);

  const grabMap = new Map<string, { workId: string; workTitle: string; release: (Partial<IndexerRelease> & { indexerId?: string | null }) | null }>();
  for (const g of grabsRes.rows) {
    grabMap.set(`${g.client_id}:${g.client_item_id.toLowerCase()}`, {
      workId: g.work_id,
      workTitle: g.work_title,
      release: g.release,
    });
  }

  const fileSizes = new Set<number>();
  const fileNames = new Set<string>();
  const workDirTotals = new Map<string, number>();
  for (const file of filesRes.rows) {
    const sz = Number(file.size);
    if (sz > 0) {
      fileSizes.add(sz);
      const dirKey = `${file.work_id}:${dirname(file.path)}`;
      workDirTotals.set(dirKey, (workDirTotals.get(dirKey) ?? 0) + sz);
    }
    fileNames.add(normName(basename(file.path)));
    const parentName = normName(basename(dirname(file.path)));
    if (parentName.length >= 6) fileNames.add(parentName);
    if (file.release_title) fileNames.add(normName(file.release_title));
  }
  for (const totalSz of workDirTotals.values()) {
    if (totalSz > 0) fileSizes.add(totalSz);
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

    // Probe trackers with bounded concurrency (5) for up to 50 eligible torrents.
    const probeTargets = client.trackers
      ? items.filter((it) => !it.trackerError && (it.state === 'seeding' || it.state === 'stalled' || it.state === 'completed' || it.state === 'failed')).slice(0, 50)
      : [];
    const trackerErrMap = new Map<string, string>();
    let probeCursor = 0;
    const probeWorker = async () => {
      while (probeCursor < probeTargets.length) {
        const it = probeTargets[probeCursor++]!;
        const tr = await client.trackers!(it.id).catch(() => []);
        if (tr.length > 0 && tr.every((t) => !t.working)) {
          const msg = tr.find((t) => t.message && UNREGISTERED_PATTERN.test(t.message))?.message
            ?? tr.find((t) => t.message)?.message
            ?? 'Tracker not responding / unregistered';
          trackerErrMap.set(it.id, msg);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, probeTargets.length) }, () => probeWorker()));

    for (const item of items) {
      const grabHit = grabMap.get(`${row.id}:${item.id.toLowerCase()}`);
      const nameNorm = normName(item.name);
      const matchesLibraryFile = Boolean(grabHit) || fileNames.has(nameNorm) || (item.sizeBytes > 0 && fileSizes.has(item.sizeBytes));

      const trackerErr = item.trackerError ?? trackerErrMap.get(item.id) ?? null;

      const isActiveDownload = item.state === 'downloading' || item.state === 'queued';
      const issue: AuditedTorrent['issue'] = trackerErr
        ? 'tracker-error'
        : (!matchesLibraryFile && !isActiveDownload ? 'orphaned' : null);

      const seedingMinutes = item.seedingSeconds !== undefined ? Math.floor(item.seedingSeconds / 60) : null;
      const ixOpts = lookupIndexerOpts(lookup, grabHit?.release ?? null);
      const resolvedIndexerName = (grabHit?.release?.indexerId && lookup.byId.get(grabHit.release.indexerId)?.name) ?? grabHit?.release?.indexer ?? null;
      const hnr = evaluateHitAndRun(item.ratio, seedingMinutes ?? 0, ixOpts);

      torrents.push({
        clientId: row.id,
        clientName: row.name,
        hash: item.id,
        name: item.name,
        sizeBytes: item.sizeBytes,
        state: item.state,
        ratio: item.ratio ?? null,
        seedingMinutes,
        category: item.category ?? null,
        savePath: item.savePath ?? null,
        workId: grabHit?.workId ?? null,
        workTitle: grabHit?.workTitle ?? null,
        indexer: resolvedIndexerName,
        hnrProtected: hnr.protected,
        hnrRemainingMinutes: hnr.remainingMinutes,
        hnrRemainingRatio: hnr.remainingRatio,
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
      hnrProtected: torrents.filter((t) => t.hnrProtected).length,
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
    `select id, path, size::text, release_title from file where work_id = $1 and extra is null order by size desc limit 1`,
    [workId],
  );
  if (!file) throw Object.assign(new Error('This title has no library file to cross-seed'), { statusCode: 400 });

  const fileSize = Number(file.size);
  const [{ rows: grabbed }, { rows: blockedRows }] = await Promise.all([
    db.query<{ indexer: string | null; indexer_id: string | null }>(
      `select distinct release->>'indexer' as indexer, release->>'indexerId' as indexer_id from grab where work_id = $1`,
      [workId],
    ),
    db.query<{ title: string }>(`select title from blocklist where work_id = $1`, [workId]),
  ]);
  const existingIndexers = new Set(grabbed.map((g) => g.indexer).filter(Boolean));
  const existingIndexerIds = new Set(grabbed.map((g) => g.indexer_id).filter(Boolean));
  const blockedTitles = new Set(blockedRows.map((b) => b.title.toLowerCase()));

  const localParsed = parse(file.release_title || basename(file.path).replace(/\.[^.]+$/, ''));
  const workTitleNorm = normName(work.title);

  const indexers = (await activeIndexers(db, 'interactive')).filter((i) => i.implementation === 'torznab');
  const query = work.kind === 'movie'
    ? { type: 'movie' as const, q: work.year ? `${work.title} ${work.year}` : work.title, imdbId: work.imdb ?? undefined }
    : work.kind === 'series'
      ? {
          type: 'tvsearch' as const,
          q: work.title,
          tvdbId: work.tvdb ? Number(work.tvdb) : undefined,
          ...(localParsed.season !== undefined ? { season: localParsed.season } : {}),
          ...(localParsed.episodes?.length === 1 ? { episode: localParsed.episodes[0] } : {}),
        }
      : { type: 'music' as const, q: work.title };

  const localNorm = normName(file.release_title || basename(file.path).replace(/\.[^.]+$/, ''));
  const matches: CrossSeedMatch[] = [];
  const seenKeys = new Set<string>();
  let searchedIndexers = 0;

  for (const ix of indexers) {
    if ((existingIndexerIds.has(ix.id) || existingIndexers.has(ix.name)) && indexers.length > 1) continue;
    const slot = await reserveIndexerSlot(db, ix.id, indexerOptions(ix), 'api');
    if (!slot.allowed) continue;
    searchedIndexers++;
    const idx = indexerFor(ix, f);
    const t0 = Date.now();
    let releases: IndexerRelease[];
    try {
      releases = await idx.search(query);
      const lat = idx.lastLatencyMs ?? Math.max(1, Date.now() - t0);
      await recordIndexerOutcome(db, ix.id, { ok: true, latencyMs: lat }).catch(() => undefined);
    } catch (err) {
      await recordIndexerOutcome(db, ix.id, { ok: false, latencyMs: Date.now() - t0, error: (err as Error).message }).catch(() => undefined);
      releases = [];
    }
    for (const rel of releases) {
      if (rel.protocol !== 'torrent') continue;
      if (blockedTitles.has(rel.title.toLowerCase())) continue;
      const dedupeKey = rel.infoHash?.toLowerCase() || rel.downloadUrl;
      if (seenKeys.has(dedupeKey)) continue;

      const relSize = rel.sizeBytes ?? 0;
      const delta = fileSize > 0 && relSize > 0 ? Math.abs(relSize - fileSize) : Number.POSITIVE_INFINITY;
      const deltaPct = fileSize > 0 && Number.isFinite(delta) ? (delta / fileSize) * 100 : 100;
      const relNorm = normName(rel.title);
      const relParsed = parse(rel.title);
      const relTitleNorm = normName(relParsed.title);
      const titleMatches = !workTitleNorm || relTitleNorm === workTitleNorm || relNorm.includes(workTitleNorm);
      const epMatches = work.kind !== 'series'
        || (localParsed.season === undefined
          ? true
          : relParsed.season === localParsed.season
            && (!localParsed.episodes?.length || Boolean(relParsed.episodes?.some((e) => localParsed.episodes!.includes(e)))));

      let matchKind: CrossSeedMatch['matchKind'] | null = null;
      if (fileSize > 0 && relSize > 0 && delta <= 4096 && titleMatches && epMatches) {
        matchKind = 'exact-size';
      } else if (localNorm.length >= 12 && relNorm === localNorm) {
        matchKind = 'release-name';
      } else if (fileSize > 0 && relSize > 0 && deltaPct <= 0.5 && titleMatches && epMatches) {
        matchKind = 'near-size';
      }

      if (matchKind) {
        seenKeys.add(dedupeKey);
        matches.push({
          release: rel,
          matchKind,
          sizeDeltaBytes: Number.isFinite(delta) ? delta : Number.MAX_SAFE_INTEGER,
          sizeDeltaPct: Number.isFinite(deltaPct) ? Number(deltaPct.toFixed(3)) : 100,
        });
      }
    }
  }

  const MATCH_RANK: Record<CrossSeedMatch['matchKind'], number> = { 'exact-size': 0, 'release-name': 1, 'near-size': 2 };
  matches.sort((a, b) => MATCH_RANK[a.matchKind] - MATCH_RANK[b.matchKind] || a.sizeDeltaBytes - b.sizeDeltaBytes);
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
      const client = clientFor(row, f);
      const wantDeleteData = req.query.deleteData === 'true';
      let deleteData = wantDeleteData;
      let targetItem: QueueItem | undefined;
      let mappings: PathMapping[] = [];
      if (wantDeleteData) {
        const [items, maps, filesRes, rootsRes] = await Promise.all([
          client.list().catch(() => [] as QueueItem[]),
          pathMappings(db),
          db.query<{ path: string }>(`select path from file`),
          db.query<{ path: string }>(`select path from root_folder`),
        ]);
        mappings = maps;
        targetItem = items.find((it) => it.id.toLowerCase() === req.params.hash.toLowerCase());
        const libPaths = [...filesRes.rows.map((r) => r.path), ...rootsRes.rows.map((r) => r.path)];
        if (!targetItem || !canSafelyDeleteTorrentData(mappings, row.id, targetItem, libPaths)) {
          return reply.code(409).send({
            error: 'Refused to delete torrent data because this torrent points to or overlaps a library folder. Remove the torrent without deleting data instead.',
          });
        }
        deleteData = true;
      }
      await removeFromClient(db, client, row, req.params.hash, deleteData, targetItem, mappings);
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

  app.post<{ Body: { downloadUrl: string; title: string; workId?: string; fileId?: string; clientId?: string; savePath?: string } }>('/api/seeding/cross-seed/add', {
    schema: {
      body: {
        type: 'object',
        required: ['downloadUrl', 'title'],
        additionalProperties: false,
        properties: {
          downloadUrl: { type: 'string', minLength: 1, maxLength: 2000, pattern: '^(https?://|magnet:)' },
          title: { type: 'string', minLength: 1, maxLength: 500 },
          workId: { type: 'string', format: 'uuid' },
          fileId: { type: 'string', format: 'uuid' },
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
    const torrentClients = rows.filter((r) => clientFor(r, f).protocol === 'torrent');
    let preferredClientId: string | null = null;
    if (!req.body.clientId && req.body.workId && torrentClients.length > 1) {
      const { rows: [recentGrab] } = await db.query<{ client_id: string }>(
        `select client_id from grab
         where work_id = $1 and client_id is not null and status in ('grabbed', 'downloading', 'importing', 'imported')
         order by grabbed_at desc limit 1`,
        [req.body.workId],
      );
      preferredClientId = recentGrab?.client_id ?? null;
    }
    const target = (preferredClientId ? torrentClients.find((r) => r.id === preferredClientId) : undefined) ?? torrentClients[0];
    if (!target) return reply.code(400).send({ error: 'No enabled torrent download client configured' });

    // Resolve client-visible data directory from existing grab, path mapping, or hardlink staging so the client can verify existing bytes.
    let resolvedSavePath = req.body.savePath?.trim() || undefined;
    let warning: string | undefined;
    if (!resolvedSavePath && (req.body.workId || req.body.fileId)) {
      const client = clientFor(target, f);
      if (req.body.workId) {
        const { rows: [origGrab] } = await db.query<{ client_item_id: string | null }>(
          `select client_item_id from grab where work_id = $1 and client_id = $2 and client_item_id is not null order by grabbed_at desc limit 1`,
          [req.body.workId, target.id],
        );
        if (origGrab?.client_item_id) {
          const active = await client.list().catch(() => [] as QueueItem[]);
          const hit = active.find((t) => t.id.toLowerCase() === origGrab.client_item_id!.toLowerCase());
          if (hit?.savePath) resolvedSavePath = hit.savePath;
        }
      }
      if (!resolvedSavePath) {
        const { rows: [file] } = req.body.fileId
          ? await db.query<{ id: string; work_id: string; path: string }>(`select id, work_id, path from file where id = $1 limit 1`, [req.body.fileId])
          : await db.query<{ id: string; work_id: string; path: string }>(`select id, work_id, path from file where work_id = $1 and extra is null order by size desc limit 1`, [req.body.workId]);
        if (file?.path) {
          const mappings = await pathMappings(db);
          const clientMappings = mappings.filter((m) => !m.clientId || m.clientId === target.id);
          const mapped = remotePathMatch(mappings, target.id, dirname(file.path));
          if (mapped.matched) {
            resolvedSavePath = mapped.remote;
          } else if (clientMappings.length > 0) {
            // Client uses explicit remote path mappings that do not cover the library directory.
            // Try staging a hardlink inside a client-visible mapped directory so the client can hash-verify existing bytes.
            let stagedRemote: string | undefined;
            try {
              const { rows: siblingFiles } = await db.query<{ path: string }>(
                `select path from file where work_id = $1`,
                [file.work_id],
              );
              const fileDir = dirname(file.path);
              const filesToStage = siblingFiles
                .map((sf) => sf.path)
                .filter((p) => dirname(p) === fileDir);
              if (!filesToStage.includes(file.path)) filesToStage.unshift(file.path);

              await access(file.path);
              // Only sweep unreferenced stale staging folders when we can verify active torrents across enabled torrent clients.
              let activeLocalPaths: string[] | null = [];
              for (const tc of torrentClients) {
                try {
                  const tcItems = await clientFor(tc, f).list();
                  for (const t of tcItems) {
                    if (t.savePath) activeLocalPaths.push(normPath(mapPath(mappings, tc.id, t.savePath)));
                    if (t.contentPath) activeLocalPaths.push(normPath(mapPath(mappings, tc.id, t.contentPath)));
                  }
                } catch {
                  // Cannot verify active torrents reliably; skip stale sweep to avoid deleting active seeds.
                  activeLocalPaths = null;
                  break;
                }
              }
              const staleCutoff = Date.now() - 30 * 86_400_000;
              for (const m of clientMappings) {
                const crossRoot = join(trimSlash(m.local), '.muse-cross-seed');
                if (activeLocalPaths !== null) {
                  for (const ent of await readdir(crossRoot, { withFileTypes: true }).catch(() => [])) {
                    if (!ent.isDirectory() || ent.name === file.work_id) continue;
                    const full = join(crossRoot, ent.name);
                    const fullNorm = normPath(full);
                    const isActiveSeed = activeLocalPaths.some((p) => p === fullNorm || p.startsWith(`${fullNorm}/`));
                    if (isActiveSeed) continue;
                    const st = await lstat(full).catch(() => null);
                    if (st && st.mtimeMs < staleCutoff) await rm(full, { recursive: true, force: true }).catch(() => undefined);
                  }
                }
                const stagingDir = join(crossRoot, file.work_id);
                try {
                  await mkdir(stagingDir, { recursive: true });
                  for (const srcPath of filesToStage) {
                    const stagedFile = join(stagingDir, basename(srcPath));
                    await link(srcPath, stagedFile).catch((err: NodeJS.ErrnoException) => {
                      if (err.code !== 'EEXIST') throw err;
                    });
                  }
                  stagedRemote = remotePathFor(mappings, target.id, stagingDir);
                  break;
                } catch {
                  // Cross-device link or unwritable root; try next mapping.
                }
              }
            } catch {
              // Source library file not reachable locally for hardlink staging.
            }
            if (stagedRemote) {
              resolvedSavePath = stagedRemote;
            } else {
              return reply.code(400).send({
                error: `Cannot map library file "${file.path}" to a path visible to ${target.name}. Add a path mapping for "${dirname(file.path)}", keep the original torrent active, or specify savePath explicitly.`,
              });
            }
          } else {
            resolvedSavePath = dirname(file.path);
            warning = 'No active torrent or path mapping found; using the library directory directly. Confirm the download client can see this path before resuming.';
          }
        }
      }
    } else if (!resolvedSavePath) {
      warning = 'No source title or savePath was provided; the client will use its default download directory.';
    }

    const res = await clientFor(target, f).add({
      url: req.body.downloadUrl,
      category: target.category ?? 'muse-cross-seed',
      savePath: resolvedSavePath,
      paused: true,
    });
    await logActivity(db, {
      kind: 'seeding',
      workId: req.body.workId ?? null,
      message: `Added cross-seed “${req.body.title}” paused to ${target.name} for data verification`,
    });
    return reply.code(201).send({
      ok: true,
      id: res.id,
      clientId: target.id,
      clientName: target.name,
      savePath: resolvedSavePath ?? null,
      paused: true,
      ...(warning ? { warning } : {}),
    });
  });
}
