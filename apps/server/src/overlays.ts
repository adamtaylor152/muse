// Kometa-grade non-destructive visual poster overlays (zero YAML):
// 4K, Dolby Vision / HDR, Dolby Atmos, rating badges, and Leaving Soon ribbons via ffmpeg,
// with automatic original-poster backup and one-click restore on Plex.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';
import { ffmpegAvailable } from './diagnostics.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { withPlex, type ServerRow } from './routes-mediaserver.ts';

const execFileAsync = promisify(execFile);

export type OverlayCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type OverlayStyle = 'pill' | 'ribbon';

export type OverlayConfig = {
  enabled: boolean;
  show4k: boolean;
  showHdr: boolean;
  showAtmos: boolean;
  showRating: boolean;
  showLeavingSoon: boolean;
  corner: OverlayCorner;
  style: OverlayStyle;
  autoSync: boolean;
};

export const DEFAULT_OVERLAY_CONFIG: OverlayConfig = {
  enabled: false,
  show4k: true,
  showHdr: true,
  showAtmos: true,
  showRating: true,
  showLeavingSoon: true,
  corner: 'top-left',
  style: 'pill',
  autoSync: false,
};

export type OverlayBadge = {
  kind: '4k' | 'hdr' | 'atmos' | 'rating' | 'leaving';
  label: string;
  bgHex: string;
  fgHex: string;
};

export type OverlayWorkFacts = {
  resolution?: string | null;
  hdr?: string[];
  atmos?: boolean;
  voteAverage?: number | null;
  leavingSoon?: boolean;
};

export type OverlayRenderer = (inputBytes: Uint8Array, badges: OverlayBadge[], config: OverlayConfig) => Promise<Uint8Array>;

export async function getOverlayConfig(db: pg.Pool): Promise<OverlayConfig> {
  const saved = await getSetting<Partial<OverlayConfig>>(db, 'overlays.config');
  return { ...DEFAULT_OVERLAY_CONFIG, ...(saved ?? {}) };
}

export async function setOverlayConfig(db: pg.Pool, patch: Partial<OverlayConfig>): Promise<OverlayConfig> {
  const next = { ...(await getOverlayConfig(db)), ...patch };
  await setSetting(db, 'overlays.config', next);
  return next;
}

/** Pure resolver: determines which visual badges a library title should wear given its file facts & config. */
export function badgesForWork(facts: OverlayWorkFacts, cfg: OverlayConfig): OverlayBadge[] {
  const out: OverlayBadge[] = [];
  if (cfg.show4k && facts.resolution && /2160|4k/i.test(facts.resolution)) {
    out.push({ kind: '4k', label: '4K', bgHex: '0xf59e0b', fgHex: '0x111111' });
  }
  if (cfg.showHdr && facts.hdr?.length) {
    const joined = facts.hdr.join(' ').toLowerCase();
    const label = joined.includes('dv') || joined.includes('dolby') ? 'DV'
      : joined.includes('hdr10+') || joined.includes('hdr10plus') ? 'HDR10+'
      : 'HDR';
    out.push({ kind: 'hdr', label, bgHex: '0x0ea5e9', fgHex: '0xffffff' });
  }
  if (cfg.showAtmos && facts.atmos) {
    out.push({ kind: 'atmos', label: 'ATMOS', bgHex: '0x8b5cf6', fgHex: '0xffffff' });
  }
  if (cfg.showRating && typeof facts.voteAverage === 'number' && facts.voteAverage > 0) {
    out.push({ kind: 'rating', label: `${facts.voteAverage.toFixed(1)}`, bgHex: '0x10b981', fgHex: '0x052e16' });
  }
  if (cfg.showLeavingSoon && facts.leavingSoon) {
    out.push({ kind: 'leaving', label: 'LEAVING SOON', bgHex: '0xef4444', fgHex: '0xffffff' });
  }
  return out;
}

function escapeDrawtext(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/** Builds an ffmpeg video filtergraph that draws crisp corner badges and an optional Leaving Soon banner. */
export function buildOverlayFiltergraph(badges: OverlayBadge[], cfg: OverlayConfig): string {
  const regular = badges.filter((b) => b.kind !== 'leaving');
  const leaving = badges.find((b) => b.kind === 'leaving');
  const filters: string[] = [];

  const pad = 16;
  const pillH = cfg.style === 'ribbon' ? 32 : 34;
  const gap = 8;
  const isRight = cfg.corner.endsWith('right');
  const isBottom = cfg.corner.startsWith('bottom');

  regular.forEach((b, idx) => {
    const w = Math.max(58, b.label.length * 14 + 24);
    // drawbox uses iw/ih; drawtext uses main_w/main_h (w/h).
    const boxX = isRight ? `iw-${w}-${pad}` : `${pad}`;
    const txtX = isRight ? `w-${w}-${pad}` : `${pad}`;
    const offset = pad + idx * (pillH + gap);
    const boxY = isBottom ? `ih-${offset + pillH}` : `${offset}`;
    const txtY = isBottom ? `h-${offset + pillH}` : `${offset}`;
    filters.push(`drawbox=x=${boxX}:y=${boxY}:w=${w}:h=${pillH}:color=${b.bgHex}@0.92:t=fill`);
    filters.push(
      `drawtext=text='${escapeDrawtext(b.label)}':x=${txtX}+(${w}-text_w)/2:y=${txtY}+(${pillH}-text_h)/2:fontsize=18:fontcolor=${b.fgHex}`,
    );
  });

  if (leaving) {
    const barH = 42;
    const boxY = isBottom ? '0' : `ih-${barH}`;
    const txtY = isBottom ? '0' : `h-${barH}`;
    filters.push(`drawbox=x=0:y=${boxY}:w=iw:h=${barH}:color=${leaving.bgHex}@0.92:t=fill`);
    filters.push(
      `drawtext=text='${escapeDrawtext(leaving.label)}':x=(w-text_w)/2:y=${txtY}+(${barH}-text_h)/2:fontsize=20:fontcolor=${leaving.fgHex}`,
    );
  }

  return filters.join(',');
}

/** Renders badges onto a poster JPEG/PNG using ffmpeg in a temporary directory. */
export async function renderOverlayImage(
  inputBytes: Uint8Array,
  badges: OverlayBadge[],
  cfg: OverlayConfig,
  runner?: OverlayRenderer,
): Promise<Uint8Array> {
  if (!badges.length) return inputBytes;
  if (runner) return runner(inputBytes, badges, cfg);
  if (!(await ffmpegAvailable())) {
    throw new Error('ffmpeg is not installed on this host — install ffmpeg or run the official Muse 360 Docker image to render poster overlays');
  }
  const dir = await mkdtemp(join(tmpdir(), 'muse-overlay-'));
  const inFile = join(dir, 'in.jpg');
  const outFile = join(dir, 'out.jpg');
  try {
    await writeFile(inFile, inputBytes);
    const vf = buildOverlayFiltergraph(badges, cfg);
    const ffmpeg = resolveBin('ffmpeg');
    try {
      await execFileAsync(ffmpeg, ['-y', '-i', inFile, '-vf', vf, '-q:v', '2', outFile], { timeout: 15_000 });
    } catch {
      // Fallback if ffmpeg was compiled without libfreetype (drawtext): still composite clean drawbox pills.
      const boxOnly = vf.split(',').filter((f) => f.startsWith('drawbox=')).join(',');
      await execFileAsync(ffmpeg, ['-y', '-i', inFile, '-vf', boxOnly, '-q:v', '2', outFile], { timeout: 15_000 });
    }
    return new Uint8Array(await readFile(outFile));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type CandidateRow = {
  workId: string;
  title: string;
  year: number | null;
  kind: string;
  posterPath: string | null;
  voteAverage: number | null;
  leavingSoon: boolean;
  resolution: string | null;
  hdr: string[] | null;
  atmos: boolean;
  serverId: string | null;
  serverKind: string | null;
  serverName: string | null;
  serverSettings: Record<string, unknown> | null;
  itemKey: string | null;
  appliedBadges: string[] | null;
};

const itemLocks = new Map<string, Promise<unknown>>();

/** Serializes apply & restore operations for each (serverId, itemKey) so concurrent calls cannot drop a backup. */
function withOverlayItemLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = itemLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.finally(() => {
    if (itemLocks.get(key) === cleanup) itemLocks.delete(key);
  });
  itemLocks.set(key, cleanup);
  return next;
}

async function queryOverlayCandidates(db: pg.Pool, opts: { workIds?: string[]; limit?: number; offset?: number; plexOnly?: boolean } = {}): Promise<CandidateRow[]> {
  const { rows } = await db.query<CandidateRow>(
    `with file_facts as (
       select f.work_id,
              max(case
                when coalesce(f.facts->>'resolution', f.facts->'mediaInfo'->'video'->>'resolution') ~* '2160|4k' then '2160p'
                when coalesce(f.facts->>'resolution', f.facts->'mediaInfo'->'video'->>'resolution') ~* '1080' then '1080p'
                else coalesce(f.facts->>'resolution', f.facts->'mediaInfo'->'video'->>'resolution')
              end) as resolution,
              bool_or(
                coalesce((f.facts->>'atmos')::boolean, false)
                or coalesce(f.facts->'mediaInfo'->'audio'->0->>'title', '') ~* 'atmos'
                or coalesce(f.release_title, '') ~* 'atmos'
              ) as atmos,
              coalesce(
                array_agg(distinct h) filter (where h is not null and h <> ''),
                '{}'::text[]
              ) as hdr
       from file f
       left join lateral (
         select jsonb_array_elements_text(coalesce(f.facts->'hdr', '[]'::jsonb)) as h
         union
         select f.facts->'mediaInfo'->'video'->>'hdr' as h
       ) hdr_vals on true
       group by f.work_id
     )
     select w.id as "workId", w.title, w.year, w.kind,
            s.payload->>'poster_path' as "posterPath",
            nullif(s.payload->>'vote_average', '')::float8 as "voteAverage",
            exists(select 1 from retention_item rq where rq.work_id = w.id and rq.status = 'queued') as "leavingSoon",
            ff.resolution, ff.hdr, coalesce(ff.atmos, false) as atmos,
            m.id as "serverId", m.kind as "serverKind", m.name as "serverName", m.settings as "serverSettings",
            mi.key as "itemKey",
            pob.applied_badges as "appliedBadges"
     from work w
     left join external_id xt on xt.work_id = w.id and xt.provider = 'tmdb' and xt.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = xt.namespace and s.value = xt.value
     left join file_facts ff on ff.work_id = w.id
     left join media_item mi on mi.work_id = w.id and mi.type in ('movie', 'show')
     left join media_server m on m.id = mi.server_id and m.kind = 'plex'
     left join poster_overlay_backup pob on pob.work_id = w.id and pob.server_id = m.id and pob.item_key = mi.key
     where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series')
       and ($1::uuid[] is null or w.id = any ($1::uuid[]))
       and ($2::boolean = false or (m.id is not null and mi.key is not null))
     order by (ff.resolution = '2160p') desc nulls last, w.added_at desc, w.id asc, m.id asc, mi.key asc
     limit $3 offset $4`,
    [opts.workIds?.length ? opts.workIds : null, Boolean(opts.plexOnly), opts.limit ?? 100, opts.offset ?? 0],
  );
  return rows;
}

/** Applies configured visual badges to matching Plex posters, backing up each clean original first. */
export async function applyOverlays(
  db: pg.Pool,
  opts: { workIds?: string[]; fetch?: typeof fetch; runner?: OverlayRenderer } = {},
): Promise<{ applied: number; skipped: number; failed: number; errors: string[] }> {
  const cfg = await getOverlayConfig(db);
  let applied = 0, skipped = 0, failed = 0;
  const errors: string[] = [];
  const pageSize = 250;

  for (let offset = 0; ; offset += pageSize) {
    const candidates = await queryOverlayCandidates(db, { workIds: opts.workIds, limit: pageSize, offset, plexOnly: true });
    if (!candidates.length) break;

    for (const row of candidates) {
      if (!row.serverId || !row.itemKey || !row.serverSettings) continue;
      const badges = badgesForWork({
        resolution: row.resolution,
        hdr: row.hdr ?? [],
        atmos: row.atmos,
        voteAverage: row.voteAverage,
        leavingSoon: row.leavingSoon,
      }, cfg);
      const badgeLabels = badges.map((b) => b.label);

      if (!badges.length) {
        skipped++;
        continue;
      }

      const server: ServerRow = {
        id: row.serverId,
        kind: 'plex',
        name: row.serverName ?? 'Plex',
        settings: row.serverSettings as ServerRow['settings'],
      };

      const outcome = await withOverlayItemLock(`${row.serverId}:${row.itemKey}`, async (): Promise<'applied' | 'skipped' | string> => {
        try {
          const { rows: [existing] } = await db.query<{ original_poster_b64: string | null; original_poster_url: string | null; applied_badges: string[] }>(
            `select original_poster_b64, original_poster_url, applied_badges from poster_overlay_backup where work_id = $1 and server_id = $2 and item_key = $3`,
            [row.workId, row.serverId, row.itemKey],
          );

          if (existing?.applied_badges?.length && existing.applied_badges.join('|') === badgeLabels.join('|')) {
            return 'skipped';
          }

          let originalBytes: Uint8Array | null = existing?.original_poster_b64
            ? new Uint8Array(Buffer.from(existing.original_poster_b64, 'base64'))
            : null;
          let originalUrl: string | null = existing?.original_poster_url ?? null;

          if (!originalBytes) {
            await withPlex(db, server, opts.fetch, async (p) => {
              const info = await p.mediaInfo(row.itemKey!).catch(() => null);
              if (info?.thumb) {
                originalUrl = info.thumb;
                const dl = await p.downloadThumb(info.thumb);
                originalBytes = dl.bytes;
              }
            });
          }

          if (!originalBytes && row.posterPath) {
            const tmdbUrl = `https://image.tmdb.org/t/p/w500${row.posterPath}`;
            originalUrl = tmdbUrl;
            const res = await (opts.fetch ?? fetch)(tmdbUrl);
            if (res.ok) originalBytes = new Uint8Array(await res.arrayBuffer());
          }

          if (!originalBytes) return 'skipped';

          const rendered = await renderOverlayImage(originalBytes, badges, cfg, opts.runner);

          // Persist clean original backup first without overwriting prior applied_badges until upload succeeds.
          await db.query(
            `insert into poster_overlay_backup (work_id, server_id, item_key, original_poster_url, original_poster_b64, applied_badges, applied_at)
             values ($1, $2, $3, $4, $5, '{}', now())
             on conflict (work_id, server_id, item_key) do nothing`,
            [row.workId, row.serverId, row.itemKey, originalUrl, Buffer.from(originalBytes).toString('base64')],
          );

          await withPlex(db, server, opts.fetch, (p) => p.uploadPoster(row.itemKey!, rendered, 'image/jpeg'));

          await db.query(
            `update poster_overlay_backup set applied_badges = $4, applied_at = now()
             where work_id = $1 and server_id = $2 and item_key = $3`,
            [row.workId, row.serverId, row.itemKey, badgeLabels],
          );
          return 'applied';
        } catch (err) {
          return `${row.title}: ${(err as Error).message}`;
        }
      });

      if (outcome === 'applied') applied++;
      else if (outcome === 'skipped') skipped++;
      else {
        failed++;
        errors.push(outcome);
      }
    }

    if (candidates.length < pageSize) break;
  }

  if (applied > 0) {
    await logActivity(db, { kind: 'overlays', message: `Applied poster overlays to ${applied} ${applied === 1 ? 'title' : 'titles'} on Plex` });
  }
  return { applied, skipped, failed, errors: errors.slice(0, 10) };
}

/** Restores clean original posters from `poster_overlay_backup` back to Plex and removes the backup rows. */
export async function restoreOverlays(
  db: pg.Pool,
  opts: { workIds?: string[]; fetch?: typeof fetch } = {},
): Promise<{ restored: number; failed: number; errors: string[] }> {
  const { rows } = await db.query<{
    work_id: string; server_id: string; item_key: string;
    title: string; server_name: string; server_settings: ServerRow['settings'];
  }>(
    `select b.work_id, b.server_id, b.item_key,
            w.title, m.name as server_name, m.settings as server_settings
     from poster_overlay_backup b
     join work w on w.id = b.work_id
     join media_server m on m.id = b.server_id
     where ($1::uuid[] is null or b.work_id = any ($1::uuid[]))`,
    [opts.workIds?.length ? opts.workIds : null],
  );

  let restored = 0, failed = 0;
  const errors: string[] = [];

  for (const r of rows) {
    const server: ServerRow = { id: r.server_id, kind: 'plex', name: r.server_name, settings: r.server_settings };
    const outcome = await withOverlayItemLock(`${r.server_id}:${r.item_key}`, async (): Promise<'restored' | 'missing' | string> => {
      try {
        const { rows: [cur] } = await db.query<{ original_poster_url: string | null; original_poster_b64: string | null }>(
          `select original_poster_url, original_poster_b64 from poster_overlay_backup where work_id = $1 and server_id = $2 and item_key = $3`,
          [r.work_id, r.server_id, r.item_key],
        );
        if (!cur) return 'missing';
        await withPlex(db, server, opts.fetch, async (p) => {
          if (cur.original_poster_b64) {
            await p.uploadPoster(r.item_key, new Uint8Array(Buffer.from(cur.original_poster_b64, 'base64')), 'image/jpeg');
          } else if (cur.original_poster_url && /^https?:\/\//i.test(cur.original_poster_url)) {
            await p.setPoster(r.item_key, cur.original_poster_url);
          }
        });
        await db.query(
          `delete from poster_overlay_backup where work_id = $1 and server_id = $2 and item_key = $3`,
          [r.work_id, r.server_id, r.item_key],
        );
        return 'restored';
      } catch (err) {
        return `${r.title}: ${(err as Error).message}`;
      }
    });
    if (outcome === 'restored') restored++;
    else if (outcome !== 'missing') {
      failed++;
      errors.push(outcome);
    }
  }

  if (restored > 0) {
    await logActivity(db, { kind: 'overlays', message: `Restored original posters for ${restored} ${restored === 1 ? 'title' : 'titles'} on Plex` });
  }
  return { restored, failed, errors: errors.slice(0, 10) };
}

export function overlayRoutes(app: FastifyInstance, { db, fetch: f, runner }: { db: pg.Pool; fetch?: typeof fetch; runner?: OverlayRenderer }) {
  const requireAdmin = (req: { user?: Parameters<typeof can>[0] }, reply: { code: (n: number) => { send: (body: unknown) => unknown } }) => {
    if (req.user && !can(req.user, 'admin')) {
      reply.code(403).send({ error: 'Only admins can manage poster overlays' });
      return false;
    }
    return true;
  };

  app.get('/api/overlays/config', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const [config, ffmpeg, backupCountRes] = await Promise.all([
      getOverlayConfig(db),
      ffmpegAvailable(),
      db.query<{ n: number }>(`select count(*)::int as n from poster_overlay_backup`),
    ]);
    return {
      config,
      ffmpegAvailable: ffmpeg,
      backedUpCount: backupCountRes.rows[0]?.n ?? 0,
    };
  });

  app.put<{ Body: Partial<OverlayConfig> }>('/api/overlays/config', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          show4k: { type: 'boolean' },
          showHdr: { type: 'boolean' },
          showAtmos: { type: 'boolean' },
          showRating: { type: 'boolean' },
          showLeavingSoon: { type: 'boolean' },
          corner: { enum: ['top-left', 'top-right', 'bottom-left', 'bottom-right'] },
          style: { enum: ['pill', 'ribbon'] },
          autoSync: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { config: await setOverlayConfig(db, req.body) };
  });

  app.get('/api/overlays/preview', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const cfg = await getOverlayConfig(db);
    const rows = await queryOverlayCandidates(db, { limit: 12 });
    const seen = new Set<string>();
    const items = [];
    for (const r of rows) {
      if (seen.has(r.workId)) continue;
      seen.add(r.workId);
      items.push({
        workId: r.workId,
        title: r.title,
        year: r.year,
        kind: r.kind,
        posterPath: r.posterPath,
        onPlex: Boolean(r.serverId && r.itemKey),
        appliedBadges: r.appliedBadges ?? [],
        badges: badgesForWork({
          resolution: r.resolution,
          hdr: r.hdr ?? [],
          atmos: r.atmos,
          voteAverage: r.voteAverage,
          leavingSoon: r.leavingSoon,
        }, cfg),
      });
      if (items.length >= 8) break;
    }
    return { config: cfg, items };
  });

  app.post<{ Body?: { workIds?: string[] } }>('/api/overlays/apply', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { workIds: { type: 'array', maxItems: 100, items: { type: 'string', format: 'uuid' } } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return applyOverlays(db, { workIds: req.body?.workIds, fetch: f, runner });
  });

  app.post<{ Body?: { workIds?: string[] } }>('/api/overlays/restore', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { workIds: { type: 'array', maxItems: 100, items: { type: 'string', format: 'uuid' } } },
      },
    },
  }, async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return restoreOverlays(db, { workIds: req.body?.workIds, fetch: f });
  });
}
