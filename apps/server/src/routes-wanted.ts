// What's missing and what could be better (the Wanted page), bulk searches you can watch and stop, the blocklist,
// folder names between MUSE and download clients, and importing files from any folder.
import { randomUUID } from 'node:crypto';
import { access } from 'node:fs/promises';
import type { parse } from '@muse/parser';
import { label, parseMusic, upgradesWanted, type QualityTarget } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { availableFrom, clientFor, currentFileFromRow, defaultQualityTargets, mapPath, pathMappings, qualityLabel, type IntegrationRow, type ReleaseInfo } from './acquire.ts';
import { auditIntegrations } from './integration-health.ts';
import { deletePathMapping, recoverClientFailedGrabs, retryStuckPathMismatchGrabs, upsertPathMapping } from './path-healing.ts';
import { isAbsoluteCrossPlatform, normalizeRootPath } from './paths.ts';
import { formatPathProbeError, probeLocalDirectory } from './storage-audit.ts';
import { can } from './auth.ts';
import { getConfig } from './config.ts';
import { proposeImports, type ImportItem } from './folder-import.ts';
import { enqueue, getSetting, resolve, setSetting } from './jobs.ts';
import { attentionActions } from './routes-core.ts';
import { getSubtitlePolicy, openSubtitlesKey, subtitlePathFor } from './subtitles.ts';

export type WantedRow = {
  workId: string; title: string; year: number | null; kind: string; posterPath: string | null;
  /** Episodes (or 1 for a movie) missing, or files below the goal. */
  count: number;
  /** A few of them: S01E03, or the quality of the file you have. */
  labels: string[];
  lastSearchAt: string | null;
  /** A movie that isn't out yet by the release-date setting: when MUSE starts looking. */
  notOutUntil: string | null;
  /** How many of them are downloading now (for a movie, 1 when it is). */
  downloading: number;
};

const TMDB_JOIN = `left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
  left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value`;
const MAIN_COPY = `coalesce(f.facts->>'version', '') = ''`;
const LABEL = `format('S%sE%s', lpad(u.numbering->'aired'->>'season', 2, '0'), lpad(u.numbering->'aired'->>'episode', 2, '0'))`;

type Base = { workId: string; title: string; year: number | null; kind: string; count: number; latest: string | null; lastSearchAt: string | null; labels?: string[] };

/** Monitored episodes that have aired, which no main-copy file covers. */
const MISSING_EPISODES = `select u.id, u.work_id, u.air_date, u.numbering from unit u
  left join (select distinct unnest(unit_ids) as id from file f where ${MAIN_COPY}) h on h.id = u.id
  where u.kind = 'episode' and u.monitored and u.status = 'active' and u.air_date <= current_date and h.id is null`;

async function missing(db: pg.Pool): Promise<Base[]> {
  const { rows } = await db.query<Base>(
    `with eps as (select work_id, count(*)::int as n, max(air_date) as latest from (${MISSING_EPISODES}) m group by work_id)
     select w.id as "workId", w.title, w.year, w.kind, coalesce(eps.n, 1) as count, w.last_search_at as "lastSearchAt",
            coalesce(
              eps.latest,
              case when coalesce(s.payload->>'release_date', '') ~ '^\\d{4}-\\d{2}-\\d{2}$' then (s.payload->>'release_date')::date end,
              w.added_at::date
            )::text as latest
     from work w left join eps on eps.work_id = w.id ${TMDB_JOIN}
     where w.added_at is not null and w.monitored and w.status = 'active'
       and ((w.kind in ('movie', 'album', 'track') and not exists (select 1 from file f where f.work_id = w.id and ${MAIN_COPY})) or (w.kind = 'series' and eps.n > 0))`,
  );
  return rows;
}

async function couldBeBetter(db: pg.Pool): Promise<Base[]> {
  const { rows } = await db.query<{ workId: string; title: string; year: number | null; kind: string; lastSearchAt: string | null; path: string; release_title: string | null; facts: Partial<ReturnType<typeof parse>> & { mediaInfo?: { musicFormat?: string } }; size: string; imported_at: Date | null; labels: string[]; target: QualityTarget | null; original_language: string | null }>(
    `select w.id as "workId", w.title, w.year, w.kind, w.last_search_at as "lastSearchAt",
            f.path, f.release_title, f.facts, f.size, f.imported_at, s.payload->>'original_language' as original_language,
            array(select ${LABEL} from unit u where u.id = any (f.unit_ids) order by (u.numbering->'aired'->>'season')::int, (u.numbering->'aired'->>'episode')::int) as labels,
            (select config from quality_target where id = w.target_id) as target
     from file f join work w on w.id = f.work_id ${TMDB_JOIN}
     where w.added_at is not null and w.monitored and w.status = 'active' and w.kind in ('movie', 'series', 'album', 'track') and ${MAIN_COPY}
       and (w.kind in ('movie', 'album', 'track') or exists (select 1 from unit u where u.id = any (f.unit_ids) and u.monitored))
     order by f.imported_at desc`,
  );
  const { video: videoDef, music: musicDef } = await defaultQualityTargets(db);
  const videoFallback = videoDef.config;
  const musicFallback = musicDef.config;
  const out = new Map<string, Base & { labels: string[] }>();
  const seenAlbum = new Set<string>();
  for (const r of rows) {
    const isMusic = r.kind === 'album' || r.kind === 'track';
    if (isMusic) {
      if (seenAlbum.has(r.workId)) continue;
      seenAlbum.add(r.workId);
    }
    const current = currentFileFromRow({
      path: r.path,
      releaseTitle: r.release_title,
      facts: r.facts,
      size: r.size,
      firstImportedAt: r.imported_at,
      isMusic,
    });
    const tgt = r.target ?? (isMusic ? musicFallback : videoFallback);
    if (!upgradesWanted(current, tgt, { originalLanguage: r.original_language ?? undefined })) continue;
    const row = out.get(r.workId) ?? { workId: r.workId, title: r.title, year: r.year, kind: r.kind, count: 0, labels: [], lastSearchAt: r.lastSearchAt, latest: r.imported_at?.toISOString() ?? null };
    row.count += Math.max(1, r.labels.length);
    const musicHint = r.facts?.mediaInfo?.musicFormat;
    const mFmt = isMusic ? (musicHint ?? parseMusic(current.title).formats[0]) : undefined;
    const q = isMusic ? (mFmt ? label(mFmt) : 'Unknown audio') : (qualityLabel(r.facts) || 'Unknown quality');
    const eps = r.labels.length > 2 ? `${r.labels[0]}–${r.labels.at(-1)}` : r.labels.join(', ');
    if (row.labels.length < 6) row.labels.push(r.kind === 'series' ? `${eps || 'Unmatched file'}: ${q}` : q);
    out.set(r.workId, row);
  }
  return [...out.values()];
}

// ponytail: each list is built whole (about 2 s for a 4.6M-episode library) and kept two minutes, or until a search or
// import starts, so paging and filtering are instant. Build it incrementally if libraries outgrow that.
const KEEP_MS = 2 * 60_000;
const lists = new Map<string, { at: number; rows: Promise<Base[]> }>();
const listFor = (db: pg.Pool, tab: string) => {
  const hit = lists.get(tab);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.rows;
  const rows = (tab === 'upgrades' ? couldBeBetter(db) : missing(db))
    .then((r) => r.sort((a, b) => (b.latest ?? '').localeCompare(a.latest ?? '') || a.title.localeCompare(b.title)));
  rows.catch(() => lists.delete(tab));
  lists.set(tab, { at: Date.now(), rows });
  return rows;
};
export const forgetWanted = () => lists.clear();

const filtered = (rows: Base[], type?: string, q?: string) => rows.filter((r) =>
  (!type || type === 'all' || (type === 'movie' ? r.kind === 'movie' : type === 'music' ? (r.kind === 'album' || r.kind === 'track') : r.kind === 'series')) && (!q || r.title.toLowerCase().includes(q.toLowerCase())));

/** When each movie can be searched for (null: now), by the release-date setting. */
async function notOutUntil(db: pg.Pool, workIds: string[]) {
  const { rows } = await db.query<{ id: string; release: ReleaseInfo | null }>(
    `select w.id, case when s.payload is not null then jsonb_build_object('status', s.payload->'status', 'release_date', s.payload->'release_date', 'release_dates', s.payload->'release_dates') end as release
     from work w ${TMDB_JOIN} where w.id = any ($1) and w.kind = 'movie'`, [workIds]);
  const { movieAvailability, availabilityDaysEarly } = await getConfig(db, 'indexing');
  return new Map(rows.map((r) => {
    if (!r.release) return [r.id, null];
    const at = availableFrom(r.release, movieAvailability, availabilityDaysEarly);
    return [r.id, !at ? 'unknown' : at.getTime() > Date.now() ? at.toISOString() : null];
  }));
}

/** Posters, missing-episode labels and release dates for one page of rows. */
async function enrich(db: pg.Pool, tab: string, page: Base[]): Promise<WantedRow[]> {
  const ids = page.map((r) => r.workId);
  const [{ rows: posters }, out, labels, { rows: active }] = await Promise.all([
    db.query<{ id: string; poster: string | null }>(`select w.id, coalesce(s.payload->>'poster_path', w.metadata->>'poster_path') as poster from work w ${TMDB_JOIN} where w.id = any ($1)`, [ids]),
    notOutUntil(db, ids),
    tab === 'missing'
      ? db.query<{ work_id: string; labels: string[] }>(
        // Newest first, like the list.
        `select work_id, (array_agg(${LABEL} order by (u.numbering->'aired'->>'season')::int desc, (u.numbering->'aired'->>'episode')::int desc))[1:6] as labels
         from (${MISSING_EPISODES} and u.work_id = any ($1)) u group by work_id`, [ids]).then((r) => new Map(r.rows.map((x) => [x.work_id, x.labels])))
      : undefined,
    // Active downloads, and for a series which of its missing episodes they hold.
    db.query<{ work_id: string; n: number }>(
      `select g.work_id, count(distinct m.id)::int as n from grab g
       left join (${MISSING_EPISODES} and u.work_id = any ($1)) m on m.id = any (g.unit_ids)
       where g.work_id = any ($1) and g.status in ('grabbed', 'downloading', 'importing') group by g.work_id`, [ids]),
  ]);
  const poster = new Map(posters.map((p) => [p.id, p.poster]));
  const downloading = new Map(active.map((a) => [a.work_id, a.n]));
  return page.map(({ latest: _l, ...r }) => ({ ...r, labels: labels?.get(r.workId) ?? r.labels ?? [], posterPath: poster.get(r.workId) ?? null, notOutUntil: out.get(r.workId) ?? null, downloading: !downloading.has(r.workId) ? 0 : r.kind === 'series' && tab === 'missing' ? downloading.get(r.workId)! : 1 }));
}

const SUB_LANG_ALIASES: Record<string, string> = {
  en: 'en', eng: 'en', english: 'en',
  es: 'es', spa: 'es', spanish: 'es',
  fr: 'fr', fre: 'fr', fra: 'fr', french: 'fr',
  de: 'de', ger: 'de', deu: 'de', german: 'de',
  it: 'it', ita: 'it', italian: 'it',
  pt: 'pt', por: 'pt', portuguese: 'pt',
  ja: 'ja', jpn: 'ja', japanese: 'ja',
  ko: 'ko', kor: 'ko', korean: 'ko',
  zh: 'zh', chi: 'zh', zho: 'zh', chinese: 'zh',
  ru: 'ru', rus: 'ru', russian: 'ru',
  nl: 'nl', dut: 'nl', nld: 'nl', dutch: 'nl',
  pl: 'pl', pol: 'pl', polish: 'pl',
  sv: 'sv', swe: 'sv', swedish: 'sv',
  da: 'da', dan: 'da', danish: 'da',
  no: 'no', nor: 'no', nob: 'no', nno: 'no', norwegian: 'no',
  fi: 'fi', fin: 'fi', finnish: 'fi',
  ar: 'ar', ara: 'ar', arabic: 'ar',
  he: 'he', heb: 'he', hebrew: 'he',
  hi: 'hi', hin: 'hi', hindi: 'hi',
  tr: 'tr', tur: 'tr', turkish: 'tr',
  cs: 'cs', cze: 'cs', ces: 'cs', czech: 'cs',
  el: 'el', gre: 'el', ell: 'el', greek: 'el',
  hu: 'hu', hun: 'hu', hungarian: 'hu',
  ro: 'ro', rum: 'ro', ron: 'ro', romanian: 'ro',
  uk: 'uk', ukr: 'uk', ukrainian: 'uk',
  vi: 'vi', vie: 'vi', vietnamese: 'vi',
  th: 'th', tha: 'th', thai: 'th',
  id: 'id', ind: 'id', indonesian: 'id',
};

function normSubLang(code?: string | null): string {
  if (!code) return '';
  const cleaned = code.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return SUB_LANG_ALIASES[cleaned] ?? cleaned;
}

/** Seconds between titles in a bulk search, so indexers see a trickle, not a flood. */
const BULK_SPACING_SECONDS = 5;

type Bulk = { batch: string; total: number; startedAt: string; label: string };

export function wantedRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: typeof fetch }) {
  const tabQuery = { type: 'object', properties: { tab: { enum: ['missing', 'upgrades'] }, type: { enum: ['all', 'movie', 'tv', 'music'] }, q: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 500 }, offset: { type: 'integer', minimum: 0 } } } as const;

  app.get<{ Querystring: { tab?: string; type?: string; q?: string; limit?: number; offset?: number } }>('/api/wanted', { schema: { querystring: tabQuery } }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view wanted items' });
    const tab = req.query.tab ?? 'missing';
    const rows = filtered(await listFor(db, tab), req.query.type, req.query.q);
    const offset = req.query.offset ?? 0;
    return { total: rows.length, items: rows.reduce((n, r) => n + r.count, 0), rows: await enrich(db, tab, rows.slice(offset, offset + (req.query.limit ?? 50))) };
  });

  /** Admin: Quality & Media Audit dashboard — below-target titles, 4K files missing clean SRT sidecars, duplicate files, and unidentified works. */
  app.get('/api/audit', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view the library audit' });
    const [upgrades, uhdFiles, dupRows, unidRows, subPolicy, subKey] = await Promise.all([
      listFor(db, 'upgrades'),
      db.query<{
        fileId: string; workId: string; title: string; year: number | null; kind: string; path: string; size: string;
        hasImageSubtitles: boolean | null; hasTextSubtitles: boolean | null;
        subtitleLanguages: string[] | null; textSubtitleLanguages: string[] | null;
      }>(
        `select f.id as "fileId", w.id as "workId", w.title, w.year, w.kind, f.path, f.size,
                (f.facts->'mediaInfo'->>'hasImageSubtitles')::boolean as "hasImageSubtitles",
                (f.facts->'mediaInfo'->>'hasTextSubtitles')::boolean as "hasTextSubtitles",
                f.facts->'mediaInfo'->'subtitleLanguages' as "subtitleLanguages",
                f.facts->'mediaInfo'->'textSubtitleLanguages' as "textSubtitleLanguages"
         from file f join work w on w.id = f.work_id
         where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
           and f.facts->>'resolution' = '2160p'
         order by f.imported_at desc limit 100`),
      db.query<{ workId: string; title: string; year: number | null; kind: string; files: number; reclaimableBytes: number }>(
        `with g as (
           select f.work_id, case when w.kind = 'movie' then 'm' else coalesce(f.unit_ids[1]::text, f.id::text) end as grp,
                  count(*)::int as n, (sum(f.size) - max(f.size))::float8 as reclaim
           from file f join work w on w.id = f.work_id
           where w.added_at is not null and w.status = 'active' and ${MAIN_COPY}
           group by 1, 2 having count(*) > 1
         )
         select w.id as "workId", w.title, w.year, w.kind, sum(g.n)::int as files, sum(g.reclaim)::float8 as "reclaimableBytes"
         from g join work w on w.id = g.work_id
         group by w.id, w.title, w.year, w.kind order by "reclaimableBytes" desc limit 50`),
      db.query<{ workId: string; title: string; year: number | null; kind: string; path: string | null }>(
        `select w.id as "workId", w.title, w.year, w.kind, w.path
         from work w where w.added_at is not null and w.status = 'active'
           and not exists (select 1 from external_id e where e.work_id = w.id and e.status = 'current' and e.provider in ('tmdb', 'tvdb', 'musicbrainz'))
         order by w.title limit 50`),
      getSubtitlePolicy(db),
      openSubtitlesKey(db),
    ]);

    const primaryLang = subPolicy.languages[0] ?? 'en';
    const normPrimary = normSubLang(primaryLang);
    const missingSrt: { fileId: string; workId: string; title: string; year: number | null; kind: string; path: string; size: number; hasImageSubtitles?: boolean }[] = [];
    for (const f of uhdFiles.rows) {
      const embeddedLangs = (Array.isArray(f.textSubtitleLanguages) ? f.textSubtitleLanguages : Array.isArray(f.subtitleLanguages) ? f.subtitleLanguages : [])
        .map(normSubLang)
        .filter(Boolean);
      const hasPrimaryTextSub = Boolean(f.hasTextSubtitles) && embeddedLangs.includes(normPrimary);
      if (hasPrimaryTextSub && !f.hasImageSubtitles) continue;
      const srtPath = subtitlePathFor(f.path, primaryLang);
      const hasSrt = await access(srtPath).then(() => true, () => false);
      if (!hasSrt) missingSrt.push({ fileId: f.fileId, workId: f.workId, title: f.title, year: f.year, kind: f.kind, path: f.path, size: Number(f.size), ...(f.hasImageSubtitles ? { hasImageSubtitles: true } : {}) });
    }

    const totalReclaimableBytes = dupRows.rows.reduce((n, r) => n + Number(r.reclaimableBytes || 0), 0);
    return {
      summary: {
        belowTarget: upgrades.length,
        missingSrt4k: missingSrt.length,
        duplicates: dupRows.rows.length,
        unidentified: unidRows.rows.length,
        totalReclaimableBytes,
        subtitlesConfigured: Boolean(subKey),
        primarySubtitleLanguage: primaryLang,
      },
      belowTarget: upgrades.slice(0, 30),
      missingSrt4k: missingSrt.slice(0, 30),
      duplicates: dupRows.rows,
      unidentified: unidRows.rows,
    };
  });

  // ---------- Bulk search ----------
  const progress = async () => {
    const b = await getSetting<Bulk | null>(db, 'bulkSearch');
    if (!b) return null;
    const { rows } = await db.query<{ status: string; n: number }>(`select status, count(*)::int as n from job where kind = 'search-work' and payload->>'batch' = $1 group by status`, [b.batch]);
    const n = (s: string) => rows.find((r) => r.status === s)?.n ?? 0;
    const left = n('queued') + n('running');
    return { ...b, done: n('done') + n('failed'), left, running: left > 0 };
  };

  app.get('/api/search/bulk', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view bulk search status' });
    return progress();
  });

  /** Search many titles: the ones picked, or every title on a Wanted tab (movies not out yet are left out). */
  app.post<{ Body: { workIds?: string[]; tab?: 'missing' | 'upgrades'; type?: string; q?: string } }>('/api/search/bulk', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { workIds: { type: 'array', maxItems: 100_000, items: { type: 'string', format: 'uuid' } }, tab: { enum: ['missing', 'upgrades'] }, type: { enum: ['all', 'movie', 'tv', 'music'] }, q: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    let ids = req.body.workIds;
    if (!ids) {
      const rows = filtered(await listFor(db, req.body.tab ?? 'missing'), req.body.type, req.body.q);
      const out = await notOutUntil(db, rows.filter((r) => r.kind === 'movie').map((r) => r.workId));
      ids = rows.filter((r) => !out.get(r.workId)).map((r) => r.workId);
    }
    if (!ids.length) return reply.code(400).send({ error: 'Nothing to search for.' });
    const batch = randomUUID();
    // A title already waiting in the queue keeps its place and isn't counted twice.
    const { rowCount } = await db.query(
      `insert into job (kind, payload, run_after, dedupe_key, priority)
       select 'search-work', jsonb_build_object('workId', id, 'batch', $2::text), now() + make_interval(secs => (n - 1) * $3), 'search-work:' || id, -5
       from unnest($1::uuid[]) with ordinality as t(id, n)
       on conflict (dedupe_key) where dedupe_key is not null and status in ('queued', 'running') do nothing`,
      [ids, batch, BULK_SPACING_SECONDS],
    );
    const label = req.body.workIds ? `${ids.length} picked title${ids.length === 1 ? '' : 's'}` : req.body.tab === 'upgrades' ? 'everything that could be better' : 'everything missing';
    await setSetting(db, 'bulkSearch', { batch, total: rowCount ?? 0, startedAt: new Date().toISOString(), label } satisfies Bulk);
    forgetWanted();
    return reply.code(202).send(await progress());
  });

  app.delete('/api/search/bulk', async () => {
    const b = await getSetting<Bulk | null>(db, 'bulkSearch');
    const { rowCount } = b ? await db.query(`delete from job where kind = 'search-work' and status = 'queued' and payload->>'batch' = $1`, [b.batch]) : { rowCount: 0 };
    return { stopped: rowCount ?? 0, ...(await progress()) };
  });

  // ---------- Blocklist ----------
  app.get<{ Querystring: { limit?: number; offset?: number; q?: string } }>('/api/blocklist', {
    schema: { querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 500 }, offset: { type: 'integer', minimum: 0 }, q: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view the blocklist' });
    const where = `where ($1::text is null or b.title ilike '%' || $1 || '%' or w.title ilike '%' || $1 || '%')`;
    const [{ rows }, { rows: [c] }] = await Promise.all([
      db.query(`select b.id, b.work_id as "workId", w.title as "workTitle", b.title as release, b.reason, b.created_at as "createdAt"
                from blocklist b left join work w on w.id = b.work_id ${where} order by b.created_at desc limit $2 offset $3`, [req.query.q || null, req.query.limit ?? 100, req.query.offset ?? 0]),
      db.query<{ n: number }>(`select count(*)::int as n from blocklist b left join work w on w.id = b.work_id ${where}`, [req.query.q || null]),
    ]);
    return { total: c!.n, rows };
  });

  /** Lets MUSE pick these releases again. With `search`, looks for each title straight away. */
  app.post<{ Body: { ids?: number[]; all?: boolean; search?: boolean } }>('/api/blocklist/remove', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { ids: { type: 'array', items: { type: 'integer' }, maxItems: 10_000 }, all: { type: 'boolean' }, search: { type: 'boolean' } } } },
  }, async (req) => {
    const { rows } = req.body.all
      ? await db.query<{ work_id: string | null }>(`delete from blocklist returning work_id`)
      : await db.query<{ work_id: string | null }>(`delete from blocklist where id = any ($1) returning work_id`, [req.body.ids ?? []]);
    if (req.body.search) for (const id of new Set(rows.map((r) => r.work_id).filter(Boolean))) await enqueue(db, 'search-work', { workId: id }, { dedupeKey: `search-work:${id}` });
    return { removed: rows.length };
  });

  // ---------- Folder names (remote path mappings) ----------
  app.get('/api/path-mappings', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view path mappings' });
    return pathMappings(db);
  });

  app.post('/api/path-mappings/auto-detect', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can auto-detect path mappings' });
    const report = await auditIntegrations(db, { fetch: f, updateAttention: true, autoHeal: true });
    const enabledClients = report.clients.filter((c) => c.enabled);
    const reachableClients = enabledClients.filter((c) => c.reachable);
    const unreachableClients = enabledClients.filter((c) => !c.reachable).length;
    const unresolvedClients = reachableClients.filter((c) =>
      c.directories.some((d) => d.status !== 'readable' || Boolean(d.insideLibraryRoot)),
    ).length;
    const healed = reachableClients
      .map((c) => c.autoHealedMapping)
      .filter((m): m is NonNullable<typeof m> => Boolean(m));
    let retriedGrabs = healed.reduce((sum, h) => sum + h.retriedGrabs, 0);
    // Sweep eligible failed grabs across all reachable clients (path-mismatch, disappeared/re-linked IDs, or cross-fs hardlink failures).
    if (reachableClients.length > 0) {
      const { rows: clientRows } = await db.query<IntegrationRow>(
        `select id, name, implementation, settings, options, enabled, category from download_client where id = any ($1::uuid[])`,
        [reachableClients.map((c) => c.id)],
      );
      for (const row of clientRows) {
        const liveItems = await clientFor(row, f).list().catch(() => []);
        const sweep = await recoverClientFailedGrabs(db, row.id, liveItems).catch(() => ({
          retried: 0,
          remainingPathFailed: 1,
          remainingDisappeared: 1,
        }));
        retriedGrabs += sweep.retried;
        if (sweep.retried > 0 && sweep.remainingPathFailed === 0) {
          await resolve(db, `path-mismatch:${row.id}`).catch(() => undefined);
        }
        if (sweep.retried > 0 && sweep.remainingDisappeared === 0) {
          await resolve(db, `client-auto-removed:${row.id}`).catch(() => undefined);
        }
      }
    }
    return {
      checkedClients: reachableClients.length,
      unreachableClients,
      unresolvedClients,
      healed,
      retriedGrabs,
      mappings: await pathMappings(db),
    };
  });

  app.post<{ Body: { clientId?: string | null; remote: string; local: string } }>('/api/path-mappings', {
    schema: {
      body: {
        type: 'object',
        required: ['remote', 'local'],
        additionalProperties: false,
        properties: {
          clientId: { anyOf: [{ type: 'string', format: 'uuid' }, { type: 'null' }] },
          remote: { type: 'string', minLength: 1, maxLength: 1000 },
          local: { type: 'string', minLength: 1, maxLength: 1000 },
        },
      },
    },
  }, async (req, reply) => {
    const remote = normalizeRootPath(req.body.remote);
    const local = normalizeRootPath(req.body.local);
    if (!remote) return reply.code(400).send({ error: 'Enter the folder path reported by your download client (for example /downloads).' });
    if (!local || !isAbsoluteCrossPlatform(local)) {
      return reply.code(400).send({ error: process.platform === 'win32' ? 'Muse path must be a full path, like D:\\Downloads' : 'Muse path must be a full path starting with /, like /media/downloads' });
    }
    const probe = await probeLocalDirectory(local);
    if (!probe.readable) {
      let swappedRemote: string | undefined;
      if (probe.status === 'missing' && remote !== local && isAbsoluteCrossPlatform(remote)) {
        const remoteProbe = await probeLocalDirectory(remote);
        if (remoteProbe.readable) swappedRemote = remote;
      }
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const gid = typeof process.getgid === 'function' ? process.getgid() : null;
      return reply.code(400).send({
        error: formatPathProbeError(probe, { swappedRemote, uid, gid }),
        probe,
        ...(swappedRemote ? { swapped: true } : {}),
      });
    }
    const saved = await upsertPathMapping(db, { clientId: req.body.clientId ?? null, remote, local });
    if (req.body.clientId) {
      const sweep = await retryStuckPathMismatchGrabs(db, req.body.clientId).catch(() => ({ retried: 0, remainingFailed: 1 }));
      if (sweep.remainingFailed === 0) {
        await resolve(db, `path-mismatch:${req.body.clientId}`).catch(() => undefined);
      }
      await resolve(db, `client-dir:${req.body.clientId}`).catch(() => undefined);
    }
    return reply.code(201).send(saved);
  });
  app.delete<{ Params: { id: string } }>('/api/path-mappings/:id', async (req, reply) => {
    await deletePathMapping(db, req.params.id);
    return reply.code(204).send();
  });

  /** From Needs attention: save the mapping MUSE found, then retry imports for grabs that tripped over it. */
  attentionActions['path-mapping-add'] = async (d, p) => {
    const clientId = (p.clientId as string | null) ?? null;
    const saved = await upsertPathMapping(d, { clientId, remote: String(p.remote), local: String(p.local) });
    let retried = 0;
    if (p.grabId && p.remotePath) {
      const path = mapPath([saved], clientId ?? '', String(p.remotePath));
      await d.query(`update grab set status = 'importing', error = null, updated_at = now() where id = $1`, [p.grabId]);
      await enqueue(d, 'import-download', { grabId: p.grabId, path, remote: p.remotePath }, { dedupeKey: `import-download:${p.grabId}` });
      retried++;
    }
    // Also retry any other recently failed path-mismatch grabs for this client.
    let remainingFailed = 0;
    if (clientId) {
      const sweep = await retryStuckPathMismatchGrabs(d, clientId, { excludeGrabId: p.grabId ? String(p.grabId) : undefined });
      retried += sweep.retried;
      remainingFailed = sweep.remainingFailed;
      await resolve(d, `client-dir:${clientId}`);
    }
    if (remainingFailed === 0) {
      await resolve(d, `path-mismatch:${clientId ?? 'none'}`);
    }
    return `Saved. MUSE now reads ${saved.remote} as ${saved.local}${retried ? ` and is importing ${retried === 1 ? 'the download' : `${retried} downloads`}` : ''}.`;
  };

  // ---------- Import files from a folder ----------
  /** Quick-pick folder suggestions for manual import (mapped download client folders + library root folders). */
  app.get('/api/import-files/roots', async (req, reply) => {
    if (!can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can view import folders' });
    const [maps, roots] = await Promise.all([
      pathMappings(db),
      db.query<{ path: string; kind: string }>(`select path, kind from root_folder order by path`),
    ]);
    const out: { path: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const m of maps) {
      if (!seen.has(m.local)) { seen.add(m.local); out.push({ path: m.local, label: `Downloads (${m.local})` }); }
    }
    for (const r of roots.rows) {
      if (!seen.has(r.path)) { seen.add(r.path); out.push({ path: r.path, label: `${r.kind[0]!.toUpperCase() + r.kind.slice(1)} (${r.path})` }); }
    }
    return out;
  });

  // A POST, so only admins can look around the server's folders.
  app.post<{ Body: { path: string } }>('/api/import-files/scan', {
    schema: { body: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', minLength: 1, maxLength: 1000, pattern: '^(/|[a-zA-Z]:[\\\\/]|\\\\\\\\)' } } } },
  }, async (req, reply) => {
    try {
      return await proposeImports(db, req.body.path);
    } catch (err) {
      return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: (err as Error).message });
    }
  });

  app.post<{ Body: { mode: 'keep' | 'move'; items: ImportItem[] } }>('/api/import-files', {
    schema: { body: { type: 'object', required: ['mode', 'items'], additionalProperties: false, properties: {
      mode: { enum: ['keep', 'move'] },
      items: { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'object', required: ['path', 'workId'], additionalProperties: false, properties: {
        path: { type: 'string', pattern: '^(/|[a-zA-Z]:[\\\\/]|\\\\\\\\)' }, workId: { type: 'string', format: 'uuid' }, season: { type: 'integer', minimum: 0 }, episodes: { type: 'array', items: { type: 'integer', minimum: 0 }, maxItems: 50 } } } },
    } } },
  }, async (req, reply) => {
    await enqueue(db, 'import-files', { items: req.body.items, mode: req.body.mode }, { priority: 10 });
    forgetWanted();
    return reply.code(202).send({ queued: req.body.items.length });
  });
}
