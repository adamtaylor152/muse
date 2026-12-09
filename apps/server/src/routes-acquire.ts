import { join } from 'node:path';
import { CLIENT_OPTIONS, CONFIG, getConfig, INDEXER_OPTIONS, optionsSchema, sectionSchema, setConfig, type Config, type Section } from './config.ts';
import { prowlarrIndexers, type IndexerRelease } from '@muse/acquire';
import { fromArrProfile, preset, PRESETS, testTarget, type ArrCustomFormat, type ArrQualityProfile, type PresetId, type QualityTarget } from '@muse/quality';
import { parse } from '@muse/parser';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { applyRename, clientFor, DEFAULT_NAMING, findReleases, grab, indexerFor, localPath, queueSnapshot, renamePlan, type IntegrationRow , unitsFor as unitsForSeason } from './acquire.ts';
import { enqueue, getSetting, raise, setSetting } from './jobs.ts';
import { attentionActions } from './routes-core.ts';
import { importHooks } from './routes-import.ts';
import { redact, SECRET_KEYS } from './routes-mediaserver.ts';
import { sealFields } from './secrets.ts';
import { visibleWorks } from './library.ts';
import { allowedRatings } from './routes-people.ts';

type Fetch = typeof fetch;
export type MetadataKeys = { tmdb?: string; tvdb?: string; omdb?: string; opensubtitles?: string };

const uuidParam = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

/** Imported Sonarr/Radarr quality profiles become Quality Targets; anything the controls can't express is flagged for review. */
importHooks.qualityProfiles = async (db, plan) => {
  const map = new Map<number, string>();
  const app = plan.source.app;
  if (app !== 'sonarr' && app !== 'radarr') return map;
  for (const p of plan.qualityProfiles) {
    const r = fromArrProfile({ app, profile: p.raw as ArrQualityProfile, customFormats: plan.customFormats.map((c) => c.raw as ArrCustomFormat) });
    const name = (await db.query(`select 1 from quality_target where name = $1`, [r.target.name])).rowCount ? `${r.target.name} (${app})` : r.target.name;
    const { rows: [row] } = await db.query<{ id: string }>(`insert into quality_target (name, config) values ($1, $2) on conflict (name) do update set config = excluded.config returning id`, [name, { ...r.target, name }]);
    map.set(p.sourceId, row!.id);
    if (r.unmapped.length) {
      await raise(db, { kind: 'unmapped-format', tone: 'info', title: `Check “${name}”: ${r.unmapped.length} custom format${r.unmapped.length === 1 ? '' : 's'} became custom rules`, detail: r.unmapped.map((u) => u.name).join(', '), actions: [{ label: 'Open Quality Targets', action: 'open', payload: { to: '/settings' } }, { label: 'Looks fine', action: 'dismiss' }], dedupeKey: `unmapped:${row!.id}` });
    }
  }
  return map;
};

function integrationRoutes(app: FastifyInstance, db: pg.Pool, table: 'indexer' | 'download_client', f?: Fetch) {
  const base = table === 'indexer' ? '/api/indexers' : '/api/download-clients';
  const make = (r: IntegrationRow) => (table === 'indexer' ? indexerFor(r, f) : clientFor(r, f));
  const test = async (r: IntegrationRow) => {
    try {
      if (table === 'indexer') {
        await (make(r) as ReturnType<typeof indexerFor>).caps(true);
        return { ok: true as const };
      }
      return await (make(r) as ReturnType<typeof clientFor>).test();
    } catch (err) {
      return { ok: false as const, error: (err as Error).message };
    }
  };
  const cols = table === 'indexer' ? 'id, name, implementation, settings, options, enabled, priority, last_ok_at as "lastOkAt", last_error as "lastError", latency_ms as "latencyMs", failures, disabled_until as "disabledUntil"' : 'id, name, implementation, settings, options, enabled, category';
  const defaults = table === 'indexer' ? INDEXER_OPTIONS : CLIENT_OPTIONS;

  app.get(base, async () => (await db.query(`select ${cols} from ${table} order by name`)).rows.map((r) => ({ ...r, settings: redact(r.settings), options: { ...defaults, ...r.options } })));

  app.post<{ Body: { name: string; implementation: string; settings: Record<string, unknown>; enabled?: boolean; priority?: number; category?: string } }>(base, {
    schema: { body: { type: 'object', required: ['name', 'implementation', 'settings'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 }, implementation: { type: 'string' }, settings: { type: 'object', required: ['url'], properties: { url: { type: 'string', pattern: '^https?://' } } }, enabled: { type: 'boolean' }, priority: { type: 'integer' }, category: { type: 'string' } } } },
  }, async (req, reply) => {
    const r = { id: '', enabled: true, ...req.body } as IntegrationRow;
    let result;
    try {
      result = await test(r);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    if (!result.ok) return reply.code(400).send({ error: result.error });
    const { rows: [row] } = table === 'indexer'
      ? await db.query(`insert into indexer (name, implementation, settings, enabled, priority) values ($1, $2, $3, $4, $5) returning id`, [r.name, r.implementation.toLowerCase(), sealFields(r.settings), r.enabled, req.body.priority ?? 25])
      : await db.query(`insert into download_client (name, implementation, settings, enabled, category) values ($1, $2, $3, $4, $5) returning id`, [r.name, r.implementation.toLowerCase(), sealFields(r.settings), r.enabled, req.body.category ?? 'muse']);
    return reply.code(201).send({ id: row.id, ...result });
  });

  /** Secrets left out of the body keep their stored value. */
  app.patch<{ Params: { id: string }; Body: { name?: string; settings?: Record<string, unknown>; options?: Record<string, unknown>; enabled?: boolean; priority?: number; category?: string } }>(`${base}/:id`, {
    schema: { params: uuidParam, body: { type: 'object', properties: { options: optionsSchema(table) } } },
  }, async (req, reply) => {
    const { rows: [cur] } = await db.query<IntegrationRow>(`select id, name, implementation, settings, enabled from ${table} where id = $1`, [req.params.id]);
    if (!cur) return reply.code(404).send({ error: 'Not found' });
    const incoming = Object.fromEntries(Object.entries(req.body.settings ?? {}).filter(([k, v]) => !(SECRET_KEYS.test(k) && (v === '' || (typeof v === 'object' && v !== null)))));
    const next = { ...cur, ...req.body, settings: { ...cur.settings, ...incoming } };
    if (req.body.settings || req.body.enabled) {
      const result = await test(next);
      if (!result.ok) return reply.code(400).send({ error: result.error });
    }
    await db.query(
      table === 'indexer'
        ? `update indexer set name = $2, settings = $3, enabled = $4, priority = coalesce($5, priority), options = options || $6, failures = 0, disabled_until = null where id = $1`
        : `update download_client set name = $2, settings = $3, enabled = $4, category = coalesce($5, category), options = options || $6 where id = $1`,
      [cur.id, next.name, sealFields(next.settings), next.enabled, table === 'indexer' ? req.body.priority ?? null : req.body.category ?? null, req.body.options ?? {}],
    );
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>(`${base}/:id`, { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from ${table} where id = $1`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(404).send({ error: 'Not found' });
  });

  app.post<{ Params: { id: string } }>(`${base}/:id/test`, { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [r] } = await db.query<IntegrationRow>(`select id, name, implementation, settings, enabled from ${table} where id = $1`, [req.params.id]);
    return r ? test(r) : reply.code(404).send({ error: 'Not found' });
  });
}

export function acquireRoutes(app: FastifyInstance, { db, fetch: f }: { db: pg.Pool; fetch?: Fetch }) {
  integrationRoutes(app, db, 'indexer', f);
  integrationRoutes(app, db, 'download_client', f);

  attentionActions['indexer-retry'] = async (d, p) => {
    await d.query(`update indexer set disabled_until = null where id = $1`, [p.id]);
    return 'MUSE will use it on the next search.';
  };

  /** Adds every indexer Prowlarr manages (as Torznab/Newznab endpoints through Prowlarr). */
  app.post<{ Body: { url: string; apiKey: string } }>('/api/indexers/prowlarr', {
    schema: { body: { type: 'object', required: ['url', 'apiKey'], properties: { url: { type: 'string', pattern: '^https?://' }, apiKey: { type: 'string', minLength: 1 } } } },
  }, async (req, reply) => {
    let list;
    try {
      list = await prowlarrIndexers({ ...req.body, fetch: f });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    let added = 0;
    for (const i of list) {
      const exists = await db.query(`select 1 from indexer where settings->>'url' = $1`, [i.url]);
      if (exists.rowCount) continue;
      await db.query(`insert into indexer (name, implementation, settings) values ($1, $2, $3)`, [i.name, i.kind, sealFields({ url: i.url, apiKey: i.apiKey })]);
      added++;
    }
    return { added, total: list.length };
  });

  // ---------- Quality Targets ----------
  app.get('/api/quality/presets', async () => Object.keys(PRESETS).map((id) => ({ id, ...preset(id as PresetId) })));
  // Curated release-group lists (attribute pack) a target can copy into its trusted / never-use groups.
  app.get('/api/quality/group-lists', async () => {
    const { currentAttributePack } = await import('./changes.ts');
    return (await currentAttributePack(db))?.groupLists ?? {};
  });
  app.get('/api/quality/targets', async () => (await db.query(`select id, name, config, is_default as "isDefault", (select count(*) from work where target_id = q.id)::int as titles from quality_target q order by name`)).rows);

  const targetSchema = { type: 'object', required: ['name', 'config'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 }, config: { type: 'object', required: ['criteriaOrder'] }, isDefault: { type: 'boolean' } } } as const;
  const saveTarget = async (id: string | null, b: { name: string; config: QualityTarget; isDefault?: boolean }) => {
    const client = await db.connect();
    try {
      await client.query('begin');
      if (b.isDefault) await client.query(`update quality_target set is_default = false where is_default`);
      const { rows: [row] } = id
        ? await client.query(`update quality_target set name = $2, config = $3, is_default = coalesce($4, is_default) where id = $1 returning id`, [id, b.name, { ...b.config, name: b.name }, b.isDefault ?? null])
        : await client.query(`insert into quality_target (name, config, is_default) values ($1, $2, coalesce($3, not exists (select 1 from quality_target))) returning id`, [b.name, { ...b.config, name: b.name }, b.isDefault ?? null]);
      await client.query('commit');
      return row;
    } catch (err) {
      await client.query('rollback');
      throw err;
    } finally {
      client.release();
    }
  };
  app.post<{ Body: { name: string; config: QualityTarget; isDefault?: boolean } }>('/api/quality/targets', { schema: { body: targetSchema } }, async (req, reply) => reply.code(201).send(await saveTarget(null, req.body)));
  app.put<{ Params: { id: string }; Body: { name: string; config: QualityTarget; isDefault?: boolean } }>('/api/quality/targets/:id', { schema: { params: uuidParam, body: targetSchema } }, async (req, reply) => (await saveTarget(req.params.id, req.body)) ?? reply.code(404).send({ error: 'Not found' }));
  app.delete<{ Params: { id: string } }>('/api/quality/targets/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const r = await db.query(`delete from quality_target where id = $1 and not is_default`, [req.params.id]);
    return r.rowCount ? reply.code(204).send() : reply.code(400).send({ error: 'Pick another default before deleting this one' });
  });

  /** "Test this target": replays recently seen releases and the current library against an unsaved target. */
  app.post<{ Body: { config: QualityTarget } }>('/api/quality/test', async (req) => {
    const { rows } = await db.query<{ title: string; size: number | null }>(
      `select distinct on (t) t as title, s as size from (
         select jsonb_array_elements(data->'top')->>'title' as t, null::float8 as s from activity where kind = 'search'
         union all select release_title, size::float8 from file where release_title is not null
       ) x where t is not null limit 300`,
    );
    return testTarget(req.body.config, rows.map((r) => ({ release: parse(r.title), title: r.title, sizeBytes: r.size ?? undefined })));
  });

  // ---------- Interactive search ----------
  // Results are kept a few minutes, so sorting, filtering or reopening doesn't ask every indexer again.
  const recent = new Map<string, { at: number; body: unknown }>();
  const unitsFor = (workId: string, season?: number, episodes?: number[]) => unitsForSeason(db, workId, season, episodes);

  app.get<{ Params: { id: string }; Querystring: { season?: string; episode?: string; version?: string; q?: string; fresh?: string } }>('/api/works/:id/releases', {
    schema: { params: uuidParam, querystring: { type: 'object', properties: { season: { type: 'string' }, episode: { type: 'string' }, version: { type: 'string', format: 'uuid' }, q: { type: 'string', maxLength: 300 }, fresh: { type: 'string' } } } },
  }, async (req) => {
    const key = JSON.stringify([req.params.id, req.query.season, req.query.episode, req.query.version, req.query.q?.trim()]);
    const hit = recent.get(key);
    if (hit && !req.query.fresh && Date.now() - hit.at < 5 * 60_000) return hit.body;
    const season = req.query.season !== undefined ? Number(req.query.season) : undefined;
    const episode = req.query.episode !== undefined ? Number(req.query.episode) : undefined;
    const unitIds = await unitsFor(req.params.id, season, episode !== undefined ? [episode] : undefined);
    const want = season === undefined ? undefined : { season, episodes: episode !== undefined ? [episode] : undefined, unitIds, label: '' };
    const text = req.query.q?.trim();
    const { decisions } = await findReleases(db, req.params.id, want, f, req.query.version ?? null, 'interactive', text ? { text, anyTitle: true } : {});
    const body = decisions.map((d, i) => {
      const r = d.candidate.release;
      return {
        rank: i + 1, release: d.release, accepted: d.accepted, verdict: d.verdict, rejections: d.rejections, matches: d.matches, misses: d.misses, unitIds,
        // What the name says, for the sortable columns and for which episodes a release covers.
        facts: {
          quality: [r.resolution, r.source].filter(Boolean).join(' '), resolution: r.resolution ?? null, source: r.source ?? null, codec: r.videoCodec ?? null,
          hdr: r.hdr, audio: [...r.audioCodecs.slice(0, 1), r.audioChannels, r.atmos && 'atmos'].filter(Boolean), edition: r.edition ?? null,
          service: r.streamingService ?? null, proper: r.proper || r.repack, languages: r.languages, group: r.releaseGroup ?? null, season: r.season ?? r.seasons?.[0] ?? null, episodes: r.episodes ?? null, seasonPack: Boolean(r.seasonPack), title: r.title },
      };
    });
    recent.set(key, { at: Date.now(), body });
    if (recent.size > 200) recent.delete(recent.keys().next().value!);
    return body;
  });

  /** Grabs a release. `season`/`episodes` say which episodes it covers when the name doesn't (or says it wrong). */
  app.post<{ Params: { id: string }; Body: { release: IndexerRelease; unitIds?: string[]; season?: number; episodes?: number[]; verdict?: string; version?: string | null } }>('/api/works/:id/grab', { schema: { params: uuidParam } }, async (req, reply) => {
    const unitIds = req.body.season !== undefined ? await unitsFor(req.params.id, req.body.season, req.body.episodes) : req.body.unitIds ?? [];
    const id = await grab(db, req.params.id, unitIds, { release: req.body.release, verdict: req.body.verdict }, f, req.body.version ?? null);
    return id ? reply.code(201).send({ grabId: id }) : reply.code(409).send({ error: 'No download client for this kind of release. Add one in Settings.' });
  });

  // ---------- Queue ----------
  app.get('/api/queue', async () => {
    const live = new Map(queueSnapshot().map((q) => [q.grabId, q]));
    const { rows } = await db.query(
      `select g.id, g.work_id as "workId", g.unit_ids as "unitIds", w.title, g.release->>'title' as release, g.status, g.error, g.verdict, g.grabbed_at as "grabbedAt", c.name as client
       from grab g join work w on w.id = g.work_id left join download_client c on c.id = g.client_id
       where g.status in ('grabbed', 'downloading', 'importing') or g.updated_at > now() - interval '1 day' order by g.grabbed_at desc`,
    );
    return rows.map((r) => ({ ...r, progress: live.get(r.id)?.progress ?? (r.status === 'imported' ? 1 : 0), etaSeconds: live.get(r.id)?.etaSeconds, state: live.get(r.id)?.state, sizeBytes: live.get(r.id)?.sizeBytes }));
  });

  app.delete<{ Params: { id: string }; Querystring: { deleteData?: string; blocklist?: string } }>('/api/queue/:id', { schema: { params: uuidParam } }, async (req, reply) => {
    const { rows: [g] } = await db.query(`select g.client_item_id, g.work_id, g.release, c.id as cid, c.name, c.implementation, c.settings, c.enabled from grab g left join download_client c on c.id = g.client_id where g.id = $1`, [req.params.id]);
    if (!g) return reply.code(404).send({ error: 'Not in the queue' });
    if (g.cid) await clientFor({ id: g.cid, name: g.name, implementation: g.implementation, settings: g.settings, enabled: g.enabled }, f).remove(g.client_item_id, req.query.deleteData === 'true').catch(() => undefined);
    if (req.query.blocklist === 'true') await db.query(`insert into blocklist (work_id, title, guid, reason) values ($1, $2, $3, 'Removed from the queue')`, [g.work_id, g.release.title, g.release.guid]);
    await db.query(`update grab set status = 'failed', error = 'Removed', updated_at = now() where id = $1`, [req.params.id]);
    return reply.code(204).send();
  });

  /** Import a finished download by hand (for when automatic import is off in Settings → Download handling). */
  app.post<{ Params: { id: string } }>('/api/queue/:id/import', { schema: { params: uuidParam } }, async (req, reply) => {
    const item = queueSnapshot().find((q) => q.grabId === req.params.id);
    if (!item || !['completed', 'seeding'].includes(item.state)) return reply.code(409).send({ error: 'That download hasn’t finished yet' });
    await db.query(`update grab set status = 'importing', updated_at = now() where id = $1`, [req.params.id]);
    const { rows: [g] } = await db.query<{ client_id: string }>(`select client_id from grab where id = $1`, [req.params.id]);
    const remote = item.savePath ? join(item.savePath, item.name) : null;
    await enqueue(db, 'import-download', { grabId: req.params.id, path: remote && g ? await localPath(db, g.client_id, remote) : remote, remote }, { dedupeKey: `import-download:${req.params.id}` });
    return reply.code(202).send({ queued: true });
  });

  // ---------- Rename ----------
  app.get<{ Params: { id: string } }>('/api/works/:id/rename', { schema: { params: uuidParam } }, async (req) => renamePlan(db, req.params.id));
  app.post<{ Params: { id: string } }>('/api/works/:id/rename', { schema: { params: uuidParam } }, async (req) => ({ renamed: await applyRename(db, req.params.id) }));

  // ---------- Calendar ----------
  const calendar = async (from: string | null, to: string | null) => (await db.query<{ id: string; workId: string; seriesTitle: string; title: string | null; airDate: string | null; numbering: { aired?: { season: number; episode: number } } }>(
    `select u.id, u.work_id as "workId", w.title as "seriesTitle", u.title, u.air_date as "airDate", u.numbering, u.monitored,
            exists (select 1 from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "hasFile",
            (select max(f.imported_at) from file f where f.work_id = u.work_id and u.id = any (f.unit_ids)) as "downloadedAt",
            exists (select 1 from grab g where g.work_id = u.work_id and u.id = any (g.unit_ids) and g.status in ('grabbed', 'downloading', 'importing')) as "downloading",
            coalesce(s.payload->>'poster_path', null) as "posterPath", coalesce(s.payload->>'backdrop_path', null) as "backdropPath"
     from unit u join work w on w.id = u.work_id
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and u.kind = 'episode' and u.air_date between coalesce($1::date, current_date - 7) and coalesce($2::date, current_date + 30)
     union all
     select w.id, w.id, w.title, null, (s.payload->>'release_date')::date, '{}'::jsonb, w.monitored, exists (select 1 from file where work_id = w.id),
            (select max(imported_at) from file where work_id = w.id), exists (select 1 from grab where work_id = w.id and status in ('grabbed', 'downloading', 'importing')),
            s.payload->>'poster_path', s.payload->>'backdrop_path'
     from work w join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.namespace = 'movie' and e.status = 'current'
     join source_record s on s.provider = 'tmdb' and s.namespace = 'movie' and s.value = e.value
     where w.added_at is not null and (s.payload->>'release_date')::date between coalesce($1::date, current_date - 7) and coalesce($2::date, current_date + 30)
     order by "airDate"`,
    [from, to],
  )).rows;
  app.get<{ Querystring: { from?: string; to?: string } }>('/api/calendar', async (req) => {
    const rows = await calendar(req.query.from ?? null, req.query.to ?? null);
    const seen = await visibleWorks(db, [...new Set(rows.map((r) => r.workId))], allowedRatings(req.user?.ratingCap));
    return rows.filter((r) => seen.has(r.workId));
  });

  /**
   * Subscribe from any calendar app: /api/calendar.ics?key=<personal API key>. Past 30 days to 6 months ahead.
   * Optional filters: type=tv|movie, monitored=true (only what MUSE will download).
   */
  app.get<{ Querystring: { type?: 'tv' | 'movie'; monitored?: boolean } }>('/api/calendar.ics', {
    schema: { querystring: { type: 'object', properties: { key: { type: 'string' }, type: { enum: ['tv', 'movie'] }, monitored: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const { type, monitored } = req.query;
    const d = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const esc = (t: string) => t.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const rows = (await calendar(d(-30), d(180))) as (Awaited<ReturnType<typeof calendar>>[number] & { monitored: boolean })[];
    const events = rows.filter((r) => r.airDate && (!type || (type === 'tv') === Boolean(r.numbering?.aired)) && (!monitored || r.monitored)).map((r) => {
      const day = r.airDate!.replaceAll('-', '');
      const ep = r.numbering?.aired ? ` S${String(r.numbering.aired.season).padStart(2, '0')}E${String(r.numbering.aired.episode).padStart(2, '0')}` : '';
      return ['BEGIN:VEVENT', `UID:${r.id}@muse`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${day}`, `SUMMARY:${esc(r.seriesTitle + ep + (r.title ? ` - ${r.title}` : ''))}`, 'END:VEVENT'].join('\r\n');
    });
    return reply.type('text/calendar; charset=utf-8').send(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MUSE//Calendar//EN', 'X-WR-CALNAME:MUSE', ...events, 'END:VCALENDAR', ''].join('\r\n'));
  });

  // ---------- Acquisition settings ----------
  app.get('/api/settings/media', async () => ({ naming: { ...DEFAULT_NAMING, ...(await getSetting<Record<string, string>>(db, 'naming')) }, hardlinkOnly: Boolean(await getSetting(db, 'hardlinkOnly')), shareRuleTags: Boolean(await getSetting(db, 'shareRuleTags')) }));
  app.put<{ Body: { naming?: Record<string, string>; hardlinkOnly?: boolean; shareRuleTags?: boolean } }>('/api/settings/media', async (req) => {
    if (req.body.naming) await setSetting(db, 'naming', req.body.naming);
    if (req.body.hardlinkOnly !== undefined) await setSetting(db, 'hardlinkOnly', req.body.hardlinkOnly);
    if (req.body.shareRuleTags !== undefined) await setSetting(db, 'shareRuleTags', req.body.shareRuleTags === true);
    return { ok: true };
  });

  // Behaviour settings by section (Files and import, Download handling, Release searching).
  app.get<{ Params: { section: Section } }>('/api/settings/config/:section', {
    schema: { params: { type: 'object', properties: { section: { enum: Object.keys(CONFIG) } } } },
  }, async (req) => ({ values: await getConfig(db, req.params.section), defaults: CONFIG[req.params.section] }));
  for (const section of Object.keys(CONFIG) as Section[]) {
    app.put<{ Body: Partial<Config[typeof section]> }>(`/api/settings/config/${section}`, { schema: { body: sectionSchema(section) } },
      async (req) => ({ values: await setConfig(db, section, req.body), defaults: CONFIG[section] }));
  }

  // Owner's own metadata keys. Never sent back; only whether each is set. Used from the next start.
  app.get('/api/settings/metadata-keys', async () => {
    const own = (await getSetting<MetadataKeys>(db, 'metadataKeys')) ?? {};
    return { tmdb: Boolean(own.tmdb), tvdb: Boolean(own.tvdb), omdb: Boolean(own.omdb), opensubtitles: Boolean(own.opensubtitles) };
  });
  const keyField = { type: ['string', 'null'], maxLength: 500 };
  app.put<{ Body: { tmdb?: string | null; tvdb?: string | null; omdb?: string | null; opensubtitles?: string | null } }>('/api/settings/metadata-keys', {
    schema: { body: { type: 'object', additionalProperties: false, properties: { tmdb: keyField, tvdb: keyField, omdb: keyField, opensubtitles: keyField } } },
  }, async (req) => {
    const own: MetadataKeys = { ...(await getSetting<MetadataKeys>(db, 'metadataKeys')) };
    for (const k of ['tmdb', 'tvdb', 'omdb', 'opensubtitles'] as const) {
      const v = req.body[k];
      if (v === null || v === '') delete own[k];
      else if (v) own[k] = v.trim();
    }
    await setSetting(db, 'metadataKeys', own);
    return { tmdb: Boolean(own.tmdb), tvdb: Boolean(own.tvdb), omdb: Boolean(own.omdb), opensubtitles: Boolean(own.opensubtitles), restart: true };
  });

  app.post('/api/search/missing', async (_req, reply) => {
    await enqueue(db, 'search-missing', {}, { dedupeKey: 'search-missing' });
    return reply.code(202).send({ queued: true });
  });
}
