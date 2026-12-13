// Smart Collections & Seasonal Auto-Pinning (Kometa-lite replacement for Plex, Jellyfin, and Emby).
import type { Fetch, JellyfinServer } from '@muse/mediaserver';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { withinAllowed } from './library.ts';
import { connect, withPlex, type ServerRow } from './routes-mediaserver.ts';
import { allowedRatings } from './routes-people.ts';

export type SmartCollectionServerKind = 'plex' | 'jellyfin' | 'emby';

export type SmartCollectionRules = {
  genres?: string[];
  tags?: string[];
  resolution?: string;
  hdr?: string;
  lossless?: boolean;
  audioFormat?: string;
  minRating?: number;
  yearMin?: number;
  yearMax?: number;
  unwatchedOnly?: boolean;
  maxDaysAdded?: number;
  workIds?: string[];
  /** Optional server-kind filter; when omitted, syncs across all connected Plex, Jellyfin, and Emby servers. */
  targetServers?: SmartCollectionServerKind[];
};

export type SmartCollection = {
  id: string;
  name: string;
  description: string | null;
  mediaType: 'movie' | 'series' | 'album';
  rules: SmartCollectionRules;
  seasonStart: string | null;
  seasonEnd: string | null;
  pinToHome: boolean;
  syncServers: boolean;
  enabled: boolean;
  sortBy: 'added' | 'rating' | 'year' | 'title';
  limitCount: number;
  lastSyncedAt: string | null;
  createdAt: string;
};

export type SmartCollectionItem = {
  id: string;
  title: string;
  year: number | null;
  kind: string;
  tmdbId: string | null;
  posterPath: string | null;
  rating: number | null;
  resolution: string | null;
  hdr: string[];
};

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

/** Returns true when `now` falls within an optional MM-DD..MM-DD seasonal window (supports year wrap like 11-25..01-05). */
export function isInSeason(start?: string | null, end?: string | null, now = new Date()): boolean {
  if (!start || !end) return true;
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const cur = `${mm}-${dd}`;
  if (start <= end) return cur >= start && cur <= end;
  return cur >= start || cur <= end;
}

/** Evaluates a smart collection's rule spec against the local library and returns matching titles. */
export async function evaluateSmartCollection(
  db: pg.Pool,
  spec: Pick<SmartCollection, 'mediaType' | 'rules' | 'sortBy' | 'limitCount'>,
  allowed?: string[] | null,
): Promise<SmartCollectionItem[]> {
  const r = spec.rules ?? {};
  const conds: string[] = [`w.added_at is not null`, `w.status = 'active'`, `w.kind = $1`];
  const args: unknown[] = [spec.mediaType];
  const p = (v: unknown) => { args.push(v); return `$${args.length}`; };
  if (allowed && spec.mediaType !== 'album') {
    conds.push(withinAllowed(p(allowed)));
  }

  const ruleConds: string[] = [];
  if (r.genres?.length) {
    const lower = r.genres.map((g) => g.trim().toLowerCase()).filter(Boolean);
    if (lower.length) {
      const gp = p(lower);
      ruleConds.push(`(exists (select 1 from jsonb_array_elements(coalesce(s.payload->'genres', '[]'::jsonb)) g where lower(g->>'name') = any (${gp}::text[])) or exists (select 1 from unnest(w.genres) g where lower(g) = any (${gp}::text[])))`);
    }
  }
  if (r.tags?.length) {
    const lower = r.tags.map((t) => t.trim().toLowerCase()).filter(Boolean);
    if (lower.length) {
      ruleConds.push(`w.tags && ${p(lower)}::text[]`);
    }
  }
  if (r.resolution) {
    ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and lower(coalesce(f.facts->>'resolution', '')) = lower(${p(r.resolution)}))`);
  }
  if (r.lossless) {
    ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and (lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) in ('flac', 'flac-24bit', 'alac', 'wav') or lower(f.path) ~ '\\.(flac|alac|wav|aiff)$'))`);
  }
  const ratingExpr = spec.mediaType === 'album'
    ? `case when (w.metadata->>'rating') ~ '^[0-9]+(\\.[0-9]+)?$' then (w.metadata->>'rating')::double precision end`
    : `(s.payload->>'vote_average')::double precision`;

  if (r.audioFormat) {
    const fmt = r.audioFormat.toLowerCase();
    if (fmt === 'flac-24bit') {
      ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and (
        lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) = 'flac-24bit'
        or (
          lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) <> 'flac'
          and lower(f.path) like '%.flac'
          and (
            coalesce((f.facts->'mediaInfo'->>'audioBitDepth')::int, (f.facts->>'bitDepth')::int, 0) >= 24
            or lower(coalesce(f.release_title, f.path)) ~ '(24[- ]?bit|24/(44|48|88|96|176|192))'
          )
        )
      ))`);
    } else if (fmt === 'flac') {
      ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and (lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) in ('flac', 'flac-24bit') or lower(f.path) like '%.flac'))`);
    } else {
      const fp = p(fmt);
      ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and (lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) = ${fp} or lower(f.path) like '%.' || ${fp}))`);
    }
  }
  if (r.hdr) {
    if (r.hdr.toLowerCase() === 'any') {
      ruleConds.push(`exists (select 1 from file f where f.work_id = w.id and jsonb_array_length(coalesce(f.facts->'hdr', '[]'::jsonb)) > 0)`);
    } else {
      ruleConds.push(`exists (select 1 from file f, jsonb_array_elements_text(coalesce(f.facts->'hdr', '[]'::jsonb)) h where f.work_id = w.id and lower(h) like '%' || lower(${p(r.hdr)}) || '%')`);
    }
  }
  if (typeof r.minRating === 'number' && r.minRating > 0) {
    ruleConds.push(`coalesce(${ratingExpr}, 0) >= ${p(r.minRating)}`);
  }
  if (typeof r.yearMin === 'number') ruleConds.push(`w.year >= ${p(r.yearMin)}`);
  if (typeof r.yearMax === 'number') ruleConds.push(`w.year <= ${p(r.yearMax)}`);
  if (r.unwatchedOnly) {
    ruleConds.push(`not exists (select 1 from play_history ph where ph.work_id = w.id and ph.complete) and coalesce((w.metadata->'watch'->>'viewCount')::int, 0) = 0`);
  }
  if (typeof r.maxDaysAdded === 'number' && r.maxDaysAdded > 0) {
    ruleConds.push(`w.added_at >= now() - make_interval(days => ${p(r.maxDaysAdded)})`);
  }

  const manualIds = (r.workIds ?? []).filter(Boolean);
  if (ruleConds.length && manualIds.length) {
    conds.push(`((${ruleConds.join(' and ')}) or w.id = any (${p(manualIds)}::uuid[]))`);
  } else if (ruleConds.length) {
    conds.push(...ruleConds);
  } else if (manualIds.length) {
    conds.push(`w.id = any (${p(manualIds)}::uuid[])`);
  }

  const order =
    spec.sortBy === 'rating' ? `coalesce(${ratingExpr}, 0) desc, w.title asc`
      : spec.sortBy === 'year' ? `w.year desc nulls last, w.title asc`
        : spec.sortBy === 'title' ? `w.title asc`
          : `w.added_at desc`;

  const limit = Math.max(1, Math.min(500, spec.limitCount || 50));
  const { rows } = await db.query<SmartCollectionItem>(
    `select w.id, w.title, w.year, w.kind,
       e.value as "tmdbId",
       coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as "posterPath",
       ${ratingExpr} as rating,
       (select f.facts->>'resolution' from file f where f.work_id = w.id order by f.size desc limit 1) as resolution,
       coalesce((select array(select jsonb_array_elements_text(coalesce(f.facts->'hdr', '[]'::jsonb))) from file f where f.work_id = w.id order by f.size desc limit 1), '{}') as hdr
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where ${conds.join(' and ')}
     order by ${order}
     limit ${p(limit)}`,
    args,
  );
  return rows;
}

const COL_SELECT = `
  select id, name, description, media_type as "mediaType", rules,
         season_start as "seasonStart", season_end as "seasonEnd",
         pin_to_home as "pinToHome", sync_servers as "syncServers", enabled,
         sort_by as "sortBy", limit_count as "limitCount",
         last_synced_at as "lastSyncedAt", created_at as "createdAt"
  from smart_collection`;

/** Removes a smart collection from every Plex, Jellyfin, and Emby server where we previously created it. */
async function removeCollectionFromServers(db: pg.Pool, colId: string, servers: ServerRow[], fetchImpl?: Fetch) {
  const saved = (await getSetting<Record<string, Record<string, string>>>(db, `smart_collection.keys:${colId}`)) ?? {};
  for (const row of servers) {
    const map = saved[row.id];
    if (!map) continue;
    try {
      if (row.kind === 'plex') {
        await withPlex(db, row, fetchImpl, async (plex) => {
          for (const key of Object.values(map)) await plex.deleteCollection(key).catch(() => {});
        });
      } else if (row.kind === 'jellyfin' || row.kind === 'emby') {
        const jf = connect(row, fetchImpl) as JellyfinServer;
        for (const key of Object.values(map)) await jf.deleteCollection(key).catch(() => {});
      }
    } catch { /* ignore unreachable server during cleanup */ }
  }
  await setSetting(db, `smart_collection.keys:${colId}`, {});
}

/**
 * Syncs all Smart Collections to connected Plex, Jellyfin, and Emby servers.
 * Collections outside their seasonal window (or disabled) are automatically unpinned and deleted from servers until back in season.
 */
export async function syncSmartCollections(db: pg.Pool, fetchImpl?: Fetch, now = new Date()) {
  const { rows: cols } = await db.query<SmartCollection>(`${COL_SELECT} order by name`);
  const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('plex', 'jellyfin', 'emby')`);
  if (!cols.length || !servers.length) return { collections: cols.length, synced: 0, removed: 0 };

  let synced = 0;
  let removed = 0;
  const byServerKind: Record<SmartCollectionServerKind, number> = { plex: 0, jellyfin: 0, emby: 0 };
  const errors: string[] = [];

  for (const col of cols) {
    const active = col.enabled && col.syncServers && isInSeason(col.seasonStart, col.seasonEnd, now);
    if (!active) {
      await removeCollectionFromServers(db, col.id, servers, fetchImpl);
      removed++;
      continue;
    }

    const allowedKinds = col.rules?.targetServers?.length ? new Set<SmartCollectionServerKind>(col.rules.targetServers) : null;
    const items = await evaluateSmartCollection(db, col);
    const workIds = items.map((i) => i.id);
    const saved = (await getSetting<Record<string, Record<string, string>>>(db, `smart_collection.keys:${col.id}`)) ?? {};
    const nextSaved: Record<string, Record<string, string>> = { ...saved };
    const mediaType = col.mediaType === 'series' ? 'show' : col.mediaType === 'album' ? 'album' : 'movie';
    const sectionType = mediaType === 'album' ? 'artist' : mediaType;
    let colFailed = false;

    for (const row of servers) {
      const serverKind = row.kind as SmartCollectionServerKind;
      if (allowedKinds && !allowedKinds.has(serverKind)) {
        if (saved[row.id] && Object.keys(saved[row.id]!).length > 0) {
          await removeCollectionFromServers(db, col.id, [row], fetchImpl);
          delete nextSaved[row.id];
        }
        continue;
      }
      const srvMap: Record<string, string> = { ...(saved[row.id] ?? {}) };
      try {
        const { rows: mediaRows } = workIds.length
          ? await db.query<{ key: string; section_key: string; type: 'movie' | 'show' | 'album' }>(
            `select key, section_key, type from media_item where server_id = $1 and work_id = any ($2::uuid[]) and type = $3`,
            [row.id, workIds, mediaType],
          )
          : { rows: [] };

        if (row.kind === 'jellyfin' || row.kind === 'emby') {
          const jf = connect(row, fetchImpl) as JellyfinServer;
          const wantIds = [...new Set(mediaRows.map((m) => m.key))];
          let colId = srvMap.boxset;
          if (!colId) {
            const existingCols = await jf.collections().catch(() => []);
            const found = existingCols.find((c) => c.title.toLowerCase() === col.name.toLowerCase());
            if (found) colId = found.ratingKey;
          }
          if (!wantIds.length) {
            if (colId) { await jf.deleteCollection(colId).catch(() => {}); delete srvMap.boxset; }
          } else {
            const existing = colId ? await jf.collectionItems(colId).catch(() => null) : null;
            if (!colId || existing === null) {
              colId = await jf.createCollection(col.name, wantIds);
              srvMap.boxset = colId;
              synced += wantIds.length;
              byServerKind[serverKind] += wantIds.length;
            } else {
              const haveSet = new Set(existing);
              const wantSet = new Set(wantIds);
              const toAdd = wantIds.filter((k) => !haveSet.has(k));
              const toRemove = existing.filter((k) => !wantSet.has(k));
              if (toAdd.length) await jf.addToCollection(colId, toAdd);
              if (toRemove.length) await jf.removeFromCollection(colId, toRemove).catch(() => {});
              srvMap.boxset = colId;
              synced += wantIds.length;
              byServerKind[serverKind] += wantIds.length;
            }
          }
          nextSaved[row.id] = srvMap;
          continue;
        }

        const bySection = new Map<string, string[]>();
        for (const m of mediaRows) {
          const list = bySection.get(m.section_key) ?? [];
          list.push(m.key);
          bySection.set(m.section_key, list);
        }

        await withPlex(db, row, fetchImpl, async (plex) => {
          const machineId = row.settings.machineId ?? (await plex.identity()).machineIdentifier;
          const sections = (await plex.sections()).filter((s) => s.type === sectionType);
          for (const section of sections) {
            const wantKeys = [...new Set(bySection.get(section.key) ?? [])];
            let colKey = srvMap[section.key];
            if (!colKey) {
              const existingCols = await plex.collections(section.key).catch(() => []);
              const found = existingCols.find((c) => c.title.toLowerCase() === col.name.toLowerCase());
              if (found) colKey = found.ratingKey;
            }
            if (!wantKeys.length) {
              if (colKey) { await plex.deleteCollection(colKey).catch(() => {}); delete srvMap[section.key]; }
              continue;
            }
            const existing = colKey ? await plex.collectionItems(colKey).catch(() => null) : null;
            if (!colKey || existing === null) {
              colKey = await plex.createCollection({ machineId, sectionKey: section.key, type: mediaType, title: col.name, keys: wantKeys });
              srvMap[section.key] = colKey;
              if (col.pinToHome) await plex.promoteCollection(section.key, colKey).catch(() => {});
              synced += wantKeys.length;
              byServerKind.plex += wantKeys.length;
              continue;
            }
            const haveSet = new Set(existing);
            const wantSet = new Set(wantKeys);
            const toAdd = wantKeys.filter((k) => !haveSet.has(k));
            const toRemove = existing.filter((k) => !wantSet.has(k));
            if (toAdd.length) await plex.addToCollection(colKey, machineId, toAdd);
            for (const k of toRemove) await plex.removeFromCollection(colKey, k).catch(() => {});
            if (col.pinToHome) await plex.promoteCollection(section.key, colKey).catch(() => {});
            srvMap[section.key] = colKey;
            synced += wantKeys.length;
            byServerKind.plex += wantKeys.length;
          }
        });
        nextSaved[row.id] = srvMap;
      } catch (err) {
        colFailed = true;
        nextSaved[row.id] = srvMap;
        const msg = `Couldn’t sync collection “${col.name}” on ${row.name}: ${(err as Error).message.slice(0, 160)}`;
        errors.push(msg);
        await logActivity(db, { kind: 'smart-collection-sync', message: msg });
      }
    }

    await setSetting(db, `smart_collection.keys:${col.id}`, nextSaved);
    if (!colFailed) await db.query(`update smart_collection set last_synced_at = now() where id = $1`, [col.id]);
  }

  return { collections: cols.length, synced, removed, byServerKind, ...(errors.length ? { errors } : {}) };
}

const escXml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Generates a dynamic 600x900 dark-cinema SVG collection cover poster seeded by the collection name and items. */
export function renderSmartCollectionPosterSvg(
  col: Pick<SmartCollection, 'name' | 'mediaType' | 'seasonStart' | 'seasonEnd' | 'description'>,
  items: Pick<SmartCollectionItem, 'title' | 'year'>[],
): string {
  let hash = 2166136261;
  for (let i = 0; i < col.name.length; i++) hash = Math.imul(hash ^ col.name.charCodeAt(i), 16777619);
  const hue1 = Math.abs(hash) % 360;
  const hue2 = (hue1 + 42) % 360;
  const kindLabel = col.mediaType === 'series' ? 'TV SERIES' : col.mediaType === 'album' ? 'LOSSLESS MUSIC' : 'MOVIES';
  const words = col.name.trim().split(/\s+/);
  const titleLines: string[] = [];
  let line = '';
  for (const w of words) {
    if (line && `${line} ${w}`.length > 16) {
      titleLines.push(line);
      line = w;
    } else {
      line = line ? `${line} ${w}` : w;
    }
  }
  if (line) titleLines.push(line);
  const visibleLines = titleLines.slice(0, 4);
  const topTitles = items.slice(0, 5).map((i) => `${i.title}${i.year ? ` (${i.year})` : ''}`);
  const seasonBadge = col.seasonStart && col.seasonEnd ? `${col.seasonStart} → ${col.seasonEnd}` : null;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 900" width="600" height="900">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="hsl(${hue1}, 55%, 16%)" />
      <stop offset="55%" stop-color="hsl(${hue2}, 48%, 10%)" />
      <stop offset="100%" stop-color="#07090f" />
    </linearGradient>
    <radialGradient id="glow" cx="80%" cy="18%" r="60%">
      <stop offset="0%" stop-color="hsla(${hue1}, 85%, 62%, 0.42)" />
      <stop offset="100%" stop-color="hsla(${hue1}, 85%, 62%, 0)" />
    </radialGradient>
  </defs>
  <rect width="600" height="900" fill="url(#bg)" />
  <rect width="600" height="900" fill="url(#glow)" />
  <rect x="28" y="28" width="544" height="844" rx="28" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="2" />
  <text x="58" y="96" fill="hsl(${hue1}, 90%, 75%)" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="800" letter-spacing="4">MUSE 360 · ${escXml(kindLabel)}</text>
  ${seasonBadge ? `<rect x="58" y="118" width="190" height="32" rx="16" fill="rgba(255,255,255,0.12)" /><text x="74" y="139" fill="#e2e8f0" font-family="system-ui, sans-serif" font-size="14" font-weight="700">SEASONAL · ${escXml(seasonBadge)}</text>` : ''}
  ${visibleLines.map((l, idx) => `<text x="58" y="${260 + idx * 72}" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="60" font-weight="900">${escXml(l)}</text>`).join('\n  ')}
  <line x1="58" y1="${290 + visibleLines.length * 72}" x2="220" y2="${290 + visibleLines.length * 72}" stroke="hsl(${hue1}, 85%, 64%)" stroke-width="4" stroke-linecap="round" />
  <text x="58" y="${340 + visibleLines.length * 72}" fill="#cbd5e1" font-family="system-ui, sans-serif" font-size="22" font-weight="600">${items.length} ${items.length === 1 ? 'title' : 'titles'} curated automatically</text>
  ${topTitles.map((t, idx) => `<text x="58" y="${665 + idx * 36}" fill="rgba(226,232,240,0.82)" font-family="system-ui, sans-serif" font-size="20">• ${escXml(t.slice(0, 42))}</text>`).join('\n  ')}
</svg>`;
}

const rulesSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    genres: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 60 } },
    tags: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 40 } },
    resolution: { type: 'string', maxLength: 20 },
    hdr: { type: 'string', maxLength: 20 },
    lossless: { type: 'boolean' },
    audioFormat: { type: 'string', maxLength: 24 },
    minRating: { type: 'number', minimum: 0, maximum: 10 },
    yearMin: { type: 'integer', minimum: 1880, maximum: 2100 },
    yearMax: { type: 'integer', minimum: 1880, maximum: 2100 },
    unwatchedOnly: { type: 'boolean' },
    maxDaysAdded: { type: 'integer', minimum: 1, maximum: 3650 },
    workIds: { type: 'array', maxItems: 500, items: { type: 'string', format: 'uuid' } },
    targetServers: { type: 'array', maxItems: 3, items: { enum: ['plex', 'jellyfin', 'emby'] } },
  },
};

const colBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 120 },
    description: { type: ['string', 'null'], maxLength: 400 },
    mediaType: { enum: ['movie', 'series', 'album'] },
    rules: rulesSchema,
    seasonStart: { type: ['string', 'null'], pattern: '^\\d{2}-\\d{2}$' },
    seasonEnd: { type: ['string', 'null'], pattern: '^\\d{2}-\\d{2}$' },
    pinToHome: { type: 'boolean' },
    syncServers: { type: 'boolean' },
    enabled: { type: 'boolean' },
    sortBy: { enum: ['added', 'rating', 'year', 'title'] },
    limitCount: { type: 'integer', minimum: 1, maximum: 500 },
  },
};

export function collectionRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  app.get('/api/smart-collections', async (req) => {
    const allowed = allowedRatings(req.user?.ratingCap);
    const { rows } = await db.query<SmartCollection>(`${COL_SELECT} order by created_at desc`);
    const now = new Date();
    return Promise.all(rows.map(async (c) => {
      const items = await evaluateSmartCollection(db, c, allowed);
      return {
        ...c,
        inSeason: isInSeason(c.seasonStart, c.seasonEnd, now),
        matchCount: items.length,
        previewPosters: items.slice(0, 6).map((i) => i.posterPath).filter(Boolean),
      };
    }));
  });

  app.post<{ Body: Partial<SmartCollection> & { name: string } }>('/api/smart-collections', {
    schema: { body: { ...colBodySchema, required: ['name'] } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage smart collections' });
    const b = req.body;
    const { rows: [c] } = await db.query<SmartCollection>(
      `insert into smart_collection (name, description, media_type, rules, season_start, season_end, pin_to_home, sync_servers, enabled, sort_by, limit_count)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning id, name, description, media_type as "mediaType", rules, season_start as "seasonStart", season_end as "seasonEnd",
                 pin_to_home as "pinToHome", sync_servers as "syncServers", enabled, sort_by as "sortBy", limit_count as "limitCount",
                 last_synced_at as "lastSyncedAt", created_at as "createdAt"`,
      [
        b.name.trim(),
        b.description ?? null,
        b.mediaType ?? 'movie',
        JSON.stringify(b.rules ?? {}),
        b.seasonStart ?? null,
        b.seasonEnd ?? null,
        Boolean(b.pinToHome),
        b.syncServers ?? true,
        b.enabled ?? true,
        b.sortBy ?? 'added',
        b.limitCount ?? 50,
      ],
    );
    const items = await evaluateSmartCollection(db, c!);
    return reply.code(201).send({ ...c, inSeason: isInSeason(c!.seasonStart, c!.seasonEnd), matchCount: items.length });
  });

  app.put<{ Params: { id: string }; Body: Partial<SmartCollection> }>('/api/smart-collections/:id', {
    schema: { params: uuidParam, body: colBodySchema },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage smart collections' });
    const { rows: [cur] } = await db.query<SmartCollection>(`${COL_SELECT} where id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Smart collection not found' });
    const b = req.body;
    const { rows: [upd] } = await db.query<SmartCollection>(
      `update smart_collection set name = $2, description = $3, media_type = $4, rules = $5, season_start = $6, season_end = $7,
         pin_to_home = $8, sync_servers = $9, enabled = $10, sort_by = $11, limit_count = $12 where id = $1
       returning id, name, description, media_type as "mediaType", rules, season_start as "seasonStart", season_end as "seasonEnd",
                 pin_to_home as "pinToHome", sync_servers as "syncServers", enabled, sort_by as "sortBy", limit_count as "limitCount",
                 last_synced_at as "lastSyncedAt", created_at as "createdAt"`,
      [
        req.params.id,
        b.name !== undefined ? b.name.trim() : cur.name,
        b.description !== undefined ? b.description : cur.description,
        b.mediaType ?? cur.mediaType,
        JSON.stringify(b.rules !== undefined ? b.rules : cur.rules),
        b.seasonStart !== undefined ? b.seasonStart : cur.seasonStart,
        b.seasonEnd !== undefined ? b.seasonEnd : cur.seasonEnd,
        b.pinToHome ?? cur.pinToHome,
        b.syncServers ?? cur.syncServers,
        b.enabled ?? cur.enabled,
        b.sortBy ?? cur.sortBy,
        b.limitCount ?? cur.limitCount,
      ],
    );
    const items = await evaluateSmartCollection(db, upd!);
    return { ...upd, inSeason: isInSeason(upd!.seasonStart, upd!.seasonEnd), matchCount: items.length };
  });

  app.delete<{ Params: { id: string } }>('/api/smart-collections/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can manage smart collections' });
    const { rows: servers } = await db.query<ServerRow>(`select id, kind, name, settings from media_server where kind in ('plex', 'jellyfin', 'emby')`);
    await removeCollectionFromServers(db, req.params.id, servers, f);
    const r = await db.query(`delete from smart_collection where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Smart collection not found' });
  });

  app.get<{ Params: { id: string } }>('/api/smart-collections/:id/items', { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [c] } = await db.query<SmartCollection>(`${COL_SELECT} where id = $1`, [req.params.id]);
    if (!c) return reply.code(404).send({ error: 'Smart collection not found' });
    return { collection: c, items: await evaluateSmartCollection(db, c, allowedRatings(req.user?.ratingCap)) };
  });

  app.get<{ Params: { id: string } }>('/api/smart-collections/:id/poster.svg', { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [c] } = await db.query<SmartCollection>(`${COL_SELECT} where id = $1`, [req.params.id]);
    if (!c) return reply.code(404).send({ error: 'Smart collection not found' });
    const items = await evaluateSmartCollection(db, c, allowedRatings(req.user?.ratingCap));
    return reply
      .type('image/svg+xml; charset=utf-8')
      .header('cache-control', 'private, max-age=3600')
      .send(renderSmartCollectionPosterSvg(c, items));
  });

  app.post<{ Body: { mediaType?: 'movie' | 'series' | 'album'; rules?: SmartCollectionRules; sortBy?: SmartCollection['sortBy']; limitCount?: number } }>('/api/smart-collections/preview', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mediaType: { enum: ['movie', 'series', 'album'] },
          rules: rulesSchema,
          sortBy: { enum: ['added', 'rating', 'year', 'title'] },
          limitCount: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
    },
  }, async (req) => {
    const items = await evaluateSmartCollection(db, {
      mediaType: req.body.mediaType ?? 'movie',
      rules: req.body.rules ?? {},
      sortBy: req.body.sortBy ?? 'added',
      limitCount: req.body.limitCount ?? 50,
    });
    return { count: items.length, items: items.slice(0, 24) };
  });

  app.post('/api/smart-collections/sync', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync smart collections' });
    return syncSmartCollections(db, f);
  });
}
