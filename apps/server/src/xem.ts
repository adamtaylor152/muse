// Anime & Scene Numbering Engine (Built-in XEM Mapping):
// Translates scene release season/episode/absolute numbers to canonical TVDB/TMDB episodes and back,
// backed by MUSE's Aggregator XEM cache plus per-series custom overrides in `scene_mapping`.
import type { Aggregator } from '@muse/cache';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { logActivity, publish } from './jobs.ts';
import { mapFileUnits } from './scanner.ts';

export type SceneMappingRule = {
  id?: string;
  source: 'xem' | 'manual';
  sceneSeason: number;
  sceneEpisodeStart: number;
  sceneEpisodeEnd: number | null;
  canonicalSeason: number;
  canonicalEpisodeStart: number;
  absoluteStart: number | null;
  note?: string | null;
};

function isValidSceneRule(r: unknown): r is Omit<SceneMappingRule, 'id' | 'source'> {
  if (!r || typeof r !== 'object') return false;
  const x = r as Record<string, unknown>;
  const ss = x.sceneSeason;
  const se1 = x.sceneEpisodeStart;
  const se2 = x.sceneEpisodeEnd ?? null;
  const cs = x.canonicalSeason;
  const ce1 = x.canonicalEpisodeStart;
  const abs = x.absoluteStart ?? null;
  return (
    typeof ss === 'number' && Number.isInteger(ss) && ss >= 0
    && typeof se1 === 'number' && Number.isInteger(se1) && se1 >= 1
    && (se2 === null || (typeof se2 === 'number' && Number.isInteger(se2) && se2 >= se1))
    && typeof cs === 'number' && Number.isInteger(cs) && cs >= 0
    && typeof ce1 === 'number' && Number.isInteger(ce1) && ce1 >= 1
    && (abs === null || (typeof abs === 'number' && Number.isInteger(abs) && abs >= 1))
  );
}

/**
 * Translates a scene release's (season, episode) or absolute episode number into canonical TVDB/TMDB (season, episode).
 * Manual rules take precedence over synced XEM rules.
 */
export function sceneToCanonical(
  rules: SceneMappingRule[],
  input: { season?: number; episode?: number; absolute?: number },
): { season: number; episode: number; matched: boolean } | null {
  if (!rules.length) return null;
  const ordered = [...rules].sort((a, b) => (a.source === 'manual' ? 0 : 1) - (b.source === 'manual' ? 0 : 1));

  if (input.season !== undefined && input.episode !== undefined) {
    for (const r of ordered) {
      if (r.sceneSeason !== input.season) continue;
      if (input.episode < r.sceneEpisodeStart) continue;
      if (r.sceneEpisodeEnd !== null && input.episode > r.sceneEpisodeEnd) continue;
      const offset = input.episode - r.sceneEpisodeStart;
      return {
        season: r.canonicalSeason,
        episode: r.canonicalEpisodeStart + offset,
        matched: true,
      };
    }
  }

  if (input.absolute !== undefined && input.absolute > 0) {
    for (const r of ordered) {
      if (r.absoluteStart === null || r.absoluteStart <= 0) continue;
      const span = r.sceneEpisodeEnd !== null ? (r.sceneEpisodeEnd - r.sceneEpisodeStart) : null;
      const offset = input.absolute - r.absoluteStart;
      if (offset < 0) continue;
      if (span !== null && offset > span) continue;
      return {
        season: r.canonicalSeason,
        episode: r.canonicalEpisodeStart + offset,
        matched: true,
      };
    }
  }

  return null;
}

/**
 * Translates a canonical TVDB/TMDB (season, episode) into the scene release numbering used by indexers.
 * Verifies each reverse candidate against the effective forward mapping so shadowed XEM rules are never returned.
 */
export function canonicalToScene(
  rules: SceneMappingRule[],
  canonicalSeason: number,
  canonicalEpisode: number,
): { sceneSeason: number; sceneEpisode: number; absolute: number | null } | null {
  if (!rules.length) return null;
  const ordered = [...rules].sort((a, b) => (a.source === 'manual' ? 0 : 1) - (b.source === 'manual' ? 0 : 1));
  for (const r of ordered) {
    if (r.canonicalSeason !== canonicalSeason) continue;
    const offset = canonicalEpisode - r.canonicalEpisodeStart;
    if (offset < 0) continue;
    const span = r.sceneEpisodeEnd !== null ? (r.sceneEpisodeEnd - r.sceneEpisodeStart) : null;
    if (span !== null && offset > span) continue;
    const sceneSeason = r.sceneSeason;
    const sceneEpisode = r.sceneEpisodeStart + offset;
    const fwd = sceneToCanonical(ordered, { season: sceneSeason, episode: sceneEpisode });
    if (fwd && (fwd.season !== canonicalSeason || fwd.episode !== canonicalEpisode)) continue;
    return {
      sceneSeason,
      sceneEpisode,
      absolute: r.absoluteStart !== null ? r.absoluteStart + offset : null,
    };
  }
  return null;
}

export async function getSceneMappings(db: pg.Pool | pg.ClientBase, workId: string): Promise<SceneMappingRule[]> {
  const { rows } = await db.query<{
    id: string;
    source: 'xem' | 'manual';
    scene_season: number;
    scene_episode_start: number;
    scene_episode_end: number | null;
    canonical_season: number;
    canonical_episode_start: number;
    absolute_start: number | null;
    note: string | null;
  }>(
    `select id, source, scene_season, scene_episode_start, scene_episode_end, canonical_season, canonical_episode_start, absolute_start, note
     from scene_mapping where work_id = $1
     order by (case when source = 'manual' then 0 else 1 end), scene_season asc, scene_episode_start asc`,
    [workId],
  );
  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    sceneSeason: r.scene_season,
    sceneEpisodeStart: r.scene_episode_start,
    sceneEpisodeEnd: r.scene_episode_end,
    canonicalSeason: r.canonical_season,
    canonicalEpisodeStart: r.canonical_episode_start,
    absoluteStart: r.absolute_start,
    note: r.note,
  }));
}

/** Pulls XEM scene-to-TVDB rules for a series from MUSE's Aggregator (or directly from thexem.info) and saves them. */
export async function syncXemForWork(
  db: pg.Pool,
  workId: string,
  opts: { agg?: Aggregator; fetch?: typeof fetch } = {},
): Promise<{ synced: number; source: 'aggregator' | 'direct' | 'none'; tvdbId: number | null }> {
  const { rows: [alias] } = await db.query<{ value: string }>(
    `select value from external_id where work_id = $1 and provider = 'tvdb' and status = 'current' limit 1`,
    [workId],
  );
  const tvdbId = alias ? Number(alias.value) : 0;
  if (!tvdbId || !Number.isInteger(tvdbId)) return { synced: 0, source: 'none', tvdbId: null };

  let rules: Omit<SceneMappingRule, 'id' | 'source'>[] = [];
  let source: 'aggregator' | 'direct' | 'none' = 'none';

  // 1. Try MUSE Aggregator XEM cache first and validate every rule against DB constraints.
  if (opts.agg) {
    const aggRes = await opts.agg.xemMap<{ tvdbId: number; source: string; rules: unknown[] }>(tvdbId, 'tvdb').catch(() => undefined);
    if (aggRes && Array.isArray(aggRes.rules) && aggRes.rules.length > 0 && aggRes.rules.every(isValidSceneRule)) {
      rules = aggRes.rules;
      source = 'aggregator';
    }
  }

  // 2. Fallback to direct thexem.info when aggregator is unavailable or returned no valid rules.
  if (!rules.length) {
    const f = opts.fetch ?? fetch;
    try {
      const res = await f(`https://thexem.info/map/all?id=${tvdbId}&origin=tvdb`, {
        headers: { 'user-agent': 'Muse360/1.0', accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          result?: string;
          data?: { tvdb?: { season?: number; episode?: number; absolute?: number }; scene?: { season?: number; episode?: number; absolute?: number } }[];
        };
        if (body.result === 'success' && Array.isArray(body.data)) {
          const valid = body.data
            .filter((p) =>
              Number.isInteger(p.tvdb?.season) && (p.tvdb!.season! >= 0)
              && Number.isInteger(p.tvdb?.episode) && (p.tvdb!.episode! >= 1)
              && Number.isInteger(p.scene?.season) && (p.scene!.season! >= 0)
              && Number.isInteger(p.scene?.episode) && (p.scene!.episode! >= 1),
            )
            .map((p) => ({
              sceneSeason: p.scene!.season!,
              sceneEpisode: p.scene!.episode!,
              canonicalSeason: p.tvdb!.season!,
              canonicalEpisode: p.tvdb!.episode!,
              absolute: Number.isInteger(p.tvdb?.absolute) && p.tvdb!.absolute! >= 1 ? p.tvdb!.absolute! : null,
            }))
            .sort((a, b) => a.sceneSeason - b.sceneSeason || a.sceneEpisode - b.sceneEpisode);

          for (const row of valid) {
            const prev = rules[rules.length - 1];
            const span = prev && prev.sceneEpisodeEnd !== null ? (prev.sceneEpisodeEnd - prev.sceneEpisodeStart) : -1;
            const absMatches = !prev || (
              (prev.absoluteStart === null && row.absolute === null)
              || (prev.absoluteStart !== null && row.absolute !== null && row.absolute === prev.absoluteStart + span + 1)
            );
            if (
              prev
              && prev.sceneSeason === row.sceneSeason
              && prev.canonicalSeason === row.canonicalSeason
              && prev.sceneEpisodeEnd !== null
              && row.sceneEpisode === prev.sceneEpisodeEnd + 1
              && row.canonicalEpisode === prev.canonicalEpisodeStart + span + 1
              && absMatches
            ) {
              prev.sceneEpisodeEnd = row.sceneEpisode;
            } else {
              rules.push({
                sceneSeason: row.sceneSeason,
                sceneEpisodeStart: row.sceneEpisode,
                sceneEpisodeEnd: row.sceneEpisode,
                canonicalSeason: row.canonicalSeason,
                canonicalEpisodeStart: row.canonicalEpisode,
                absoluteStart: row.absolute,
              });
            }
          }
          if (rules.length) source = 'direct';
        }
      }
    } catch {
      // Upstream unavailable; leave existing mappings untouched.
    }
  }

  if (!rules.length) return { synced: 0, source: 'none', tvdbId };

  const client = await db.connect();
  try {
    await client.query('begin');
    await client.query(`delete from scene_mapping where work_id = $1 and source = 'xem'`, [workId]);
    for (const r of rules) {
      await client.query(
        `insert into scene_mapping (work_id, source, scene_season, scene_episode_start, scene_episode_end, canonical_season, canonical_episode_start, absolute_start)
         values ($1, 'xem', $2, $3, $4, $5, $6, $7)`,
        [workId, r.sceneSeason, r.sceneEpisodeStart, r.sceneEpisodeEnd ?? null, r.canonicalSeason, r.canonicalEpisodeStart, r.absoluteStart ?? null],
      );
    }
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  await mapFileUnits(db, workId);
  await logActivity(db, { kind: 'xem-sync', workId, message: `Synced ${rules.length} XEM scene numbering rule(s) from ${source}` });
  return { synced: rules.length, source, tvdbId };
}

export function xemRoutes(app: FastifyInstance, { db, agg, fetch: f }: { db: pg.Pool; agg?: Aggregator; fetch?: typeof fetch }) {
  const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

  app.get<{ Params: { id: string } }>('/api/works/:id/scene-mappings', { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [w] } = await db.query<{ id: string; kind: string; tvdb: string | null }>(
      `select w.id, w.kind, (select value from external_id where work_id = w.id and provider = 'tvdb' and status = 'current' limit 1) as tvdb
       from work w where w.id = $1`,
      [req.params.id],
    );
    if (!w) return reply.code(404).send({ error: 'Series not found' });
    const mappings = await getSceneMappings(db, w.id);
    return { workId: w.id, tvdbId: w.tvdb ? Number(w.tvdb) : null, mappings };
  });

  app.post<{ Params: { id: string } }>('/api/works/:id/scene-mappings/sync', { schema: { params: uuidParam } }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can sync XEM scene mappings' });
    const { rows: [w] } = await db.query<{ id: string }>(`select id from work where id = $1 and kind = 'series'`, [req.params.id]);
    if (!w) return reply.code(404).send({ error: 'Series not found' });
    const res = await syncXemForWork(db, w.id, { agg, fetch: f });
    const mappings = await getSceneMappings(db, w.id);
    return { ...res, mappings };
  });

  app.post<{
    Params: { id: string };
    Body: {
      sceneSeason: number;
      sceneEpisodeStart: number;
      sceneEpisodeEnd?: number | null;
      canonicalSeason: number;
      canonicalEpisodeStart: number;
      absoluteStart?: number | null;
      note?: string;
    };
  }>('/api/works/:id/scene-mappings', {
    schema: {
      params: uuidParam,
      body: {
        type: 'object',
        required: ['sceneSeason', 'sceneEpisodeStart', 'canonicalSeason', 'canonicalEpisodeStart'],
        additionalProperties: false,
        properties: {
          sceneSeason: { type: 'integer', minimum: 0, maximum: 99 },
          sceneEpisodeStart: { type: 'integer', minimum: 1, maximum: 5000 },
          sceneEpisodeEnd: { type: ['integer', 'null'], minimum: 1, maximum: 5000 },
          canonicalSeason: { type: 'integer', minimum: 0, maximum: 99 },
          canonicalEpisodeStart: { type: 'integer', minimum: 1, maximum: 5000 },
          absoluteStart: { type: ['integer', 'null'], minimum: 1, maximum: 5000 },
          note: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can edit scene mappings' });
    const b = req.body;
    if (b.sceneEpisodeEnd != null && b.sceneEpisodeEnd < b.sceneEpisodeStart) {
      return reply.code(400).send({ error: 'sceneEpisodeEnd must be >= sceneEpisodeStart' });
    }
    const { rows: [w] } = await db.query<{ id: string }>(`select id from work where id = $1 and kind = 'series'`, [req.params.id]);
    if (!w) return reply.code(404).send({ error: 'Series not found' });
    const { rows: [created] } = await db.query<{ id: string }>(
      `insert into scene_mapping (work_id, source, scene_season, scene_episode_start, scene_episode_end, canonical_season, canonical_episode_start, absolute_start, note)
       values ($1, 'manual', $2, $3, $4, $5, $6, $7, $8) returning id`,
      [w.id, b.sceneSeason, b.sceneEpisodeStart, b.sceneEpisodeEnd ?? null, b.canonicalSeason, b.canonicalEpisodeStart, b.absoluteStart ?? null, b.note?.trim() || null],
    );
    await mapFileUnits(db, w.id);
    await logActivity(db, { kind: 'xem-mapping', workId: w.id, message: `Added scene mapping S${b.sceneSeason}E${b.sceneEpisodeStart} → S${b.canonicalSeason}E${b.canonicalEpisodeStart}` });
    return reply.code(201).send({ id: created!.id, mappings: await getSceneMappings(db, w.id) });
  });

  app.delete<{ Params: { id: string; mapId: string } }>('/api/works/:id/scene-mappings/:mapId', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, mapId: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can remove scene mappings' });
    const r = await db.query(`delete from scene_mapping where id = $1 and work_id = $2`, [req.params.mapId, req.params.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Scene mapping not found' });
    await mapFileUnits(db, req.params.id);
    publish('activity', { kind: 'xem-mapping', workId: req.params.id });
    return reply.code(204).send();
  });
}
