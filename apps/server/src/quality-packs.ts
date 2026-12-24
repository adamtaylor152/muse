// TRaSH Guides & Community Quality Rule Packs (built-in Recyclarr replacement)
// + Interactive "Test any release name" debugger against any Quality Target.
import { createHash } from 'node:crypto';
import type { Aggregator } from '@muse/cache';
import { parse } from '@muse/parser';
import { DEFAULT_ORDER, evaluate, isUpgrade, type QualityTarget } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { engineOptions } from './acquire.ts';
import { can } from './auth.ts';
import { logActivity, publish } from './jobs.ts';

export const BUILTIN_PACKS_VERSION = '2026.12.2';

export type QualityPack = {
  id: string;
  name: string;
  version: string;
  category: 'movies-tv' | 'anime' | 'music';
  tagline: string;
  description: string;
  highlights: string[];
  target: QualityTarget;
};

const NO_LOW_QUALITY_SOURCES = { telesync: 'never', cam: 'never' } as const;

const COMMON_VIDEO_TRAP_RULES: NonNullable<QualityTarget['customRules']> = [
  { pattern: '\\b(?:BDMV|BR-?DISK|BDISO|DVD-?R|COMPLETE\\.?BLURAY)\\b', rule: 'never', label: 'Block raw disc images' },
  { pattern: '\\b(?:3D|HSBS|SBS|H-?OU|Half-?OU)\\b', rule: 'never', label: 'Block 3D' },
  { pattern: '\\b(?:AI[\\s._-]?Upscal|Upscaled)\\b', rule: 'never', label: 'Block upscaled video' },
  { pattern: '\\b(?:DV|DoVi|Dolby[\\s._-]?Vision)\\b(?!.*HDR)', rule: 'avoid', label: 'Avoid Dolby Vision without HDR10' },
];

const STRICT_DV_TRAP_RULES: NonNullable<QualityTarget['customRules']> = [
  ...COMMON_VIDEO_TRAP_RULES.slice(0, 3),
  { pattern: '\\b(?:DV|DoVi|Dolby[\\s._-]?Vision)\\b(?!.*HDR)', rule: 'never', label: 'Block Dolby Vision without HDR10' },
];

export const BUILTIN_QUALITY_PACKS: readonly QualityPack[] = [
  {
    id: 'trash-4k-remux-hdr',
    name: '4K remux with HDR',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: 'Untouched 4K disc copies with lossless audio. The largest files.',
    description: 'Prefers untouched 4K disc copies with Dolby Vision that falls back to HDR10 and lossless Dolby TrueHD Atmos or DTS-HD MA audio. Blocks 3D, upscaled video and raw disc images.',
    highlights: ['4K remux or Blu-ray', 'Lossless Atmos or DTS-HD MA', 'Dolby Vision only with HDR10', 'Blocks 3D and upscales'],
    target: {
      name: '4K remux with HDR',
      kind: 'video',
      resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
      sources: { remux: 'prefer', bluray: 'prefer', webdl: 'prefer', webrip: 'avoid', hdtv: 'never', dvd: 'never', ...NO_LOW_QUALITY_SOURCES },
      hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', sdr: 'avoid' },
      videoCodecs: { h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { atmos: 'prefer', truehd: 'prefer', 'dts-x': 'prefer', 'dts-hd-ma': 'prefer', ddp: 'prefer' },
      languages: { original: 'prefer' },
      sizeMbPerHour: { min: 4000, prefer: 'larger' },
      upgrade: { until: { resolution: '2160p', source: 'remux' }, stopAfterDays: 180 },
      delay: { minutes: 120 },
      criteriaOrder: ['resolution', 'source', 'hdr', 'audio', 'releaseGroup', 'edition', 'customRules', 'videoCodec', 'language', 'streamingService', 'indexer', 'size'],
      customRules: [
        ...COMMON_VIDEO_TRAP_RULES,
        { pattern: '\\bIMAX(?:[\\s._-]?Enhanced)?\\b', rule: 'prefer', label: 'Prefer IMAX Enhanced' },
        { pattern: '\\bHybrid\\b', rule: 'prefer', label: 'Prefer hybrid releases (Dolby Vision and HDR10)' },
      ],
    },
  },
  {
    id: 'trash-4k-webdl',
    name: '4K streaming quality',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: '4K HDR from streaming services, without the size of a remux.',
    description: 'Prefers 4K releases taken from streaming services and 4K Blu-ray encodes, with Dolby Digital Plus Atmos or TrueHD audio. Blocks remuxes and Dolby Vision releases with no HDR10 fallback.',
    highlights: ['4K streaming or Blu-ray', 'Major streaming services', 'No remux-sized files', 'Blocks 3D and Dolby Vision without HDR10'],
    target: {
      name: '4K streaming quality',
      kind: 'video',
      resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
      sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', remux: 'never', hdtv: 'never', dvd: 'never', ...NO_LOW_QUALITY_SOURCES },
      hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', sdr: 'avoid' },
      videoCodecs: { h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { atmos: 'prefer', ddp: 'prefer', truehd: 'prefer', 'dts-hd-ma': 'prefer', dd: 'prefer' },
      streamingServices: { ATVP: 'prefer', AMZN: 'prefer', DSNP: 'prefer', NF: 'prefer', MAX: 'prefer', HMAX: 'prefer', PCOK: 'prefer' },
      languages: { original: 'prefer' },
      sizeMbPerHour: { min: 1500, max: 14000 },
      upgrade: { until: { resolution: '2160p', source: 'webdl' }, stopAfterDays: 90 },
      delay: { minutes: 90 },
      criteriaOrder: ['resolution', 'hdr', 'source', 'streamingService', 'releaseGroup', 'audio', 'customRules', 'videoCodec', 'language', 'edition', 'indexer', 'size'],
      customRules: [
        ...STRICT_DV_TRAP_RULES,
        { pattern: '\\bIMAX(?:[\\s._-]?Enhanced)?\\b', rule: 'prefer', label: 'Prefer IMAX Enhanced' },
      ],
    },
  },
  {
    id: 'trash-1080p-webdl',
    name: '1080p streaming and Blu-ray',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: '1080p that plays directly on every TV and phone.',
    description: 'Balances picture quality and disk space: 1080p releases from streaming services and Blu-ray, with audio most players handle without converting. Blocks low-quality sources and raw disc images.',
    highlights: ['1080p streaming or Blu-ray', 'Audio that plays directly', 'Major streaming services', 'Blocks low-quality sources'],
    target: {
      name: '1080p streaming and Blu-ray',
      kind: 'video',
      resolutions: { '1080p': 'prefer', '720p': 'prefer', '2160p': 'never', '576p': 'never', '480p': 'never' },
      sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'avoid', dvd: 'never', remux: 'never', ...NO_LOW_QUALITY_SOURCES },
      videoCodecs: { h264: 'prefer', h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { ddp: 'prefer', atmos: 'prefer', dd: 'prefer', aac: 'prefer', 'dts-hd-ma': 'prefer' },
      streamingServices: { ATVP: 'prefer', AMZN: 'prefer', DSNP: 'prefer', NF: 'prefer', MAX: 'prefer', HMAX: 'prefer', HULU: 'prefer' },
      languages: { original: 'prefer' },
      sizeMbPerHour: { min: 450, max: 4500 },
      upgrade: { until: { resolution: '1080p', source: 'webdl' }, stopAfterDays: 30 },
      delay: { minutes: 60 },
      criteriaOrder: ['resolution', 'source', 'releaseGroup', 'streamingService', 'audio', 'customRules', 'videoCodec', 'language', 'hdr', 'edition', 'indexer', 'size'],
      customRules: COMMON_VIDEO_TRAP_RULES,
    },
  },
  {
    id: 'trash-anime-dual',
    name: 'Anime with dual audio',
    version: BUILTIN_PACKS_VERSION,
    category: 'anime',
    tagline: 'Anime that prefers Japanese plus a dub, and blocks burned-in subtitles.',
    description: 'For anime libraries: prefers releases with both the original Japanese and a dubbed track, and uncensored ones. Blocks burned-in subtitles and avoids dub-only releases.',
    highlights: ['Prefers Japanese and dubbed audio', 'Prefers uncensored', 'Blocks burned-in subtitles', 'Avoids dub-only'],
    target: {
      name: 'Anime with dual audio',
      kind: 'video',
      resolutions: { '1080p': 'prefer', '2160p': 'prefer', '720p': 'prefer', '576p': 'never', '480p': 'never' },
      sources: { bluray: 'prefer', webdl: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'avoid', dvd: 'avoid', ...NO_LOW_QUALITY_SOURCES },
      videoCodecs: { h265: 'prefer', h264: 'prefer', av1: 'prefer', xvid: 'never' },
      languages: { dual: 'prefer', original: 'prefer' },
      sizeMbPerHour: { max: 8000 },
      upgrade: { until: { resolution: '1080p', source: 'bluray' }, stopAfterDays: 180 },
      criteriaOrder: ['resolution', 'source', 'releaseGroup', 'customRules', 'language', 'videoCodec', 'audio', 'hdr', 'streamingService', 'edition', 'indexer', 'size'],
      customRules: [
        ...COMMON_VIDEO_TRAP_RULES,
        { pattern: '\\bDual[\\s._-]?Audio\\b', rule: 'prefer', label: 'Prefer dual audio' },
        { pattern: '\\bUncensored\\b', rule: 'prefer', label: 'Prefer uncensored' },
        { pattern: '\\b(?:Hardsub|Hardcoded|HS)\\b', rule: 'never', label: 'Block burned-in subtitles' },
        { pattern: '\\b(?:Dub|Dubbed)\\b(?!.*Dual)', rule: 'avoid', label: 'Avoid dub-only releases' },
      ],
    },
  },
  {
    id: 'trash-hires-music',
    name: 'Lossless and hi-res music',
    version: BUILTIN_PACKS_VERSION,
    category: 'music',
    tagline: 'Lossless music only, hi-res first.',
    description: 'Accepts only lossless releases (FLAC, including 24-bit, ALAC or WAV), so MP3, AAC and Opus never qualify. Prefers digital and CD sources, avoids vinyl rips and blocks bootlegs.',
    highlights: ['FLAC, ALAC or WAV only', '24-bit hi-res first', 'Blocks lossy formats', 'Blocks bootlegs'],
    target: {
      name: 'Lossless and hi-res music',
      kind: 'music',
      audio: {
        'flac-24bit': 'must', flac: 'must', alac: 'must', wav: 'must',
        'mp3-320': 'never', 'mp3-v0': 'never', 'mp3-v2': 'never', 'mp3-256': 'never', 'mp3-192': 'never', 'mp3-128': 'never', mp3: 'never',
      },
      sizeMbPerHour: { min: 150 },
      upgrade: { until: { audio: 'flac-24bit' }, stopAfterDays: 60 },
      criteriaOrder: ['audio', 'customRules', 'releaseGroup', 'indexer', 'size'],
      customRules: [
        { pattern: '\\b(?:24[\\s._-]?bit|Hi-?Res|24-?(?:96|192|88|48))\\b', rule: 'prefer', label: 'Prefer 24-bit hi-res' },
        { pattern: '\\b(?:WEB|CD)\\b', rule: 'prefer', label: 'Prefer digital and CD sources' },
        { pattern: '\\b(?:Bootleg|Cassette|Radio[\\s._-]?Rip)\\b', rule: 'never', label: 'Block bootlegs and radio rips' },
        { pattern: '\\bVinyl\\b', rule: 'avoid', label: 'Avoid vinyl rips' },
      ],
    },
  },
];

const VALID_CRITERIA = new Set<string>(DEFAULT_ORDER);
const VALID_CATEGORIES = new Set(['movies-tv', 'anime', 'music']);

/** Validates and normalizes a remote Aggregator pack so malformed entries cannot break UI or quality evaluation. */
/** A rule keeps the aggregator's pattern and verdict; its label is Muse's wherever Muse ships a rule with the same pattern. */
function ownWords(theirs: QualityTarget, ours: QualityTarget): QualityTarget {
  const label = new Map((ours.customRules ?? []).map((r) => [r.pattern, r.label]));
  return { ...theirs, name: ours.name, ...(theirs.customRules ? { customRules: theirs.customRules.map((r) => ({ ...r, label: label.get(r.pattern) ?? r.label })) } : {}) };
}

export function normalizePack(raw: unknown, fallbackVersion: string): QualityPack | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id.trim() || typeof r.name !== 'string' || !r.name.trim()) return null;
  if (!r.target || typeof r.target !== 'object') return null;
  const t = structuredClone(r.target) as Record<string, unknown>;
  if (typeof t.name !== 'string' || !t.name.trim()) t.name = r.name.trim();
  const order = Array.isArray(t.criteriaOrder)
    ? t.criteriaOrder.filter((k): k is string => typeof k === 'string' && VALID_CRITERIA.has(k))
    : [];
  if (!order.length) return null;
  t.criteriaOrder = order;
  // MUSE ships no named release groups: admins add their own to a target.
  delete t.groups;
  // Normalize legacy `ac3` audio key to parser's `dd` codec key.
  if (t.audio && typeof t.audio === 'object' && 'ac3' in (t.audio as Record<string, unknown>)) {
    const audio = t.audio as Record<string, unknown>;
    if (!('dd' in audio)) audio.dd = audio.ac3;
    delete audio.ac3;
  }
  const version = typeof r.version === 'string' && r.version.trim() ? r.version.trim() : fallbackVersion;
  const category = typeof r.category === 'string' && VALID_CATEGORIES.has(r.category)
    ? (r.category as QualityPack['category'])
    : 'movies-tv';
  const highlights = Array.isArray(r.highlights) ? r.highlights.filter((h): h is string => typeof h === 'string') : [];
  // The words people read for a rule set Muse ships are Muse's own, whatever the aggregator sends: its copies are
  // older, carry a third-party prefix and can name release groups. Rules and versions still come from the aggregator.
  const id = r.id.trim();
  const own = BUILTIN_QUALITY_PACKS.find((p) => p.id === id);
  return {
    id,
    name: own?.name ?? r.name.trim(),
    version,
    category,
    tagline: own?.tagline ?? (typeof r.tagline === 'string' ? r.tagline : ''),
    description: own?.description ?? (typeof r.description === 'string' ? r.description : ''),
    highlights: own?.highlights ?? highlights,
    target: own ? ownWords(t as QualityTarget, own.target) : (t as QualityTarget),
  };
}

export function packConfigHash(version: string, target: QualityTarget): string {
  return createHash('sha256').update(JSON.stringify({ version, target })).digest('hex').slice(0, 24);
}

export type PackDiffEntry = {
  field: string;
  before: unknown;
  after: unknown;
};

/** Computes human-readable field-level differences across the full persisted Quality Target config. */
export function diffQualityTargets(current: QualityTarget | null, incoming: QualityTarget): PackDiffEntry[] {
  const keys: (keyof QualityTarget)[] = [
    'name', 'kind', 'resolutions', 'sources', 'hdr', 'videoCodecs', 'audio', 'languages',
    'streamingServices', 'editions', 'groups', 'indexers', 'indexerFlags',
    'sizeMbPerHour', 'sizeAround', 'upgrade', 'delay', 'criteriaOrder', 'customRules',
  ];
  const diffs: PackDiffEntry[] = [];
  for (const k of keys) {
    const a = current ? current[k] : undefined;
    const b = incoming[k];
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
      diffs.push({ field: k, before: a ?? null, after: b ?? null });
    }
  }
  return diffs;
}

/** Loads and validates quality packs from the Aggregator API first, falling back cleanly to the built-in curated registry. */
export async function fetchQualityPacks(agg?: Aggregator): Promise<{ source: 'aggregator' | 'builtin'; version: string; packs: QualityPack[] }> {
  if (agg) {
    const remote = await agg.qualityPacks<{ version?: string; packs?: unknown[] }>().catch(() => undefined);
    if (remote && Array.isArray(remote.packs)) {
      const ver = typeof remote.version === 'string' && remote.version.trim() ? remote.version.trim() : BUILTIN_PACKS_VERSION;
      const valid = remote.packs.map((p) => normalizePack(p, ver)).filter((p): p is QualityPack => Boolean(p));
      if (valid.length > 0) return { source: 'aggregator', version: ver, packs: valid };
    }
  }
  return { source: 'builtin', version: BUILTIN_PACKS_VERSION, packs: [...BUILTIN_QUALITY_PACKS] };
}

export function qualityPackRoutes(app: FastifyInstance, { db, agg }: { db: pg.Pool; agg?: Aggregator }) {
  app.get('/api/quality-packs', async () => {
    const [catalog, { rows: synced }] = await Promise.all([
      fetchQualityPacks(agg),
      db.query<{ target_id: string; target_name: string; pack_id: string; pack_version: string; synced_at: Date }>(
        `select s.target_id, t.name as target_name, s.pack_id, s.pack_version, s.synced_at
         from quality_pack_sync s join quality_target t on t.id = s.target_id`,
      ),
    ]);
    const syncedByPack = new Map<string, { targetId: string; targetName: string; version: string; syncedAt: string; updateAvailable: boolean }[]>();
    for (const r of synced) {
      const pack = catalog.packs.find((p) => p.id === r.pack_id);
      const list = syncedByPack.get(r.pack_id) ?? [];
      list.push({
        targetId: r.target_id,
        targetName: r.target_name,
        version: r.pack_version,
        syncedAt: r.synced_at.toISOString(),
        updateAvailable: Boolean(pack && pack.version !== r.pack_version),
      });
      syncedByPack.set(r.pack_id, list);
    }
    return {
      source: catalog.source,
      version: catalog.version,
      packs: catalog.packs.map((p) => ({
        ...p,
        syncedTargets: syncedByPack.get(p.id) ?? [],
      })),
    };
  });

  /** Preview the exact diff before creating or updating a Quality Target from a TRaSH pack. */
  app.post<{ Params: { id: string }; Body?: { targetId?: string; name?: string } }>('/api/quality-packs/:id/preview', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 80 } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: { targetId: { type: 'string', format: 'uuid' }, name: { type: 'string', minLength: 1, maxLength: 80 } },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can preview quality packs' });
    const catalog = await fetchQualityPacks(agg);
    const pack = catalog.packs.find((p) => p.id === req.params.id);
    if (!pack) return reply.code(404).send({ error: 'Quality pack not found' });

    let existing: { id: string; name: string; config: QualityTarget } | null = null;
    if (req.body?.targetId) {
      const { rows: [t] } = await db.query<{ id: string; name: string; config: QualityTarget }>(
        `select id, name, config from quality_target where id = $1`,
        [req.body.targetId],
      );
      if (!t) return reply.code(404).send({ error: 'Target quality profile not found' });
      existing = t;
    }

    const incoming: QualityTarget = { ...structuredClone(pack.target), name: req.body?.name?.trim() || existing?.name || pack.target.name };
    // Packs carry no release groups; the admin's own lists survive a sync.
    if (existing?.config.groups) incoming.groups = existing.config.groups;
    const diffs = diffQualityTargets(existing?.config ?? null, incoming);
    return {
      pack: { id: pack.id, name: pack.name, version: pack.version },
      mode: existing ? 'update' : 'create',
      targetId: existing?.id ?? null,
      targetName: incoming.name,
      configHash: packConfigHash(pack.version, incoming),
      changedFields: diffs.length,
      diffs,
    };
  });

  /** Apply a TRaSH quality pack to create a new Quality Target or sync an existing one atomically. */
  app.post<{ Params: { id: string }; Body?: { targetId?: string; name?: string; setDefault?: boolean; expectedHash?: string } }>('/api/quality-packs/:id/apply', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 80 } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targetId: { type: 'string', format: 'uuid' },
          name: { type: 'string', minLength: 1, maxLength: 80 },
          setDefault: { type: 'boolean' },
          expectedHash: { type: 'string', maxLength: 64 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can apply quality packs' });
    const catalog = await fetchQualityPacks(agg);
    const pack = catalog.packs.find((p) => p.id === req.params.id);
    if (!pack) return reply.code(404).send({ error: 'Quality pack not found' });

    const client = await db.connect();
    let targetId = req.body?.targetId ?? null;
    let targetName = req.body?.name?.trim() || pack.target.name;
    let keptGroups: QualityTarget['groups'];
    try {
      await client.query('begin');

      if (targetId) {
        const { rows: [cur] } = await client.query<{ id: string; name: string; config: QualityTarget }>(`select id, name, config from quality_target where id = $1 for update`, [targetId]);
        if (!cur) {
          await client.query('rollback');
          return reply.code(404).send({ error: 'Quality target not found' });
        }
        targetName = req.body?.name?.trim() || cur.name;
        keptGroups = cur.config.groups;
      }

      const config: QualityTarget = { ...structuredClone(pack.target), name: targetName };
      if (keptGroups) config.groups = keptGroups;
      const currentHash = packConfigHash(pack.version, config);
      if (req.body?.expectedHash && req.body.expectedHash !== currentHash) {
        await client.query('rollback');
        return reply.code(409).send({ error: 'This quality pack changed since you previewed it. Preview again before applying.' });
      }

      let makeDefault = Boolean(req.body?.setDefault);
      if (targetId) {
        await client.query(`update quality_target set name = $2, config = $3 where id = $1`, [targetId, targetName, JSON.stringify(config)]);
      } else {
        const { rows: [dup] } = await client.query<{ id: string }>(`select id from quality_target where name = $1`, [targetName]);
        if (dup) {
          await client.query('rollback');
          return reply.code(409).send({ error: `A quality target named “${targetName}” already exists. Pick a different name or select that target to update it.` });
        }
        // Preserve first-video-target default behavior on fresh installs.
        if (!makeDefault && config.kind !== 'music') {
          const { rows: [def] } = await client.query<{ n: number }>(`select count(*)::int as n from quality_target where is_default`);
          if ((def?.n ?? 0) === 0) makeDefault = true;
        }
        const { rows: [created] } = await client.query<{ id: string }>(
          `insert into quality_target (name, config) values ($1, $2) returning id`,
          [targetName, JSON.stringify(config)],
        );
        targetId = created!.id;
      }

      if (makeDefault && targetId) {
        // Two-step update avoids partial unique index violations on `is_default`.
        await client.query(`update quality_target set is_default = false where is_default and id <> $1`, [targetId]);
        await client.query(`update quality_target set is_default = true where id = $1`, [targetId]);
      }

      await client.query(
        `insert into quality_pack_sync (target_id, pack_id, pack_version, synced_at) values ($1, $2, $3, now())
         on conflict (target_id) do update set pack_id = excluded.pack_id, pack_version = excluded.pack_version, synced_at = now()`,
        [targetId, pack.id, pack.version],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      if ((err as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: `A quality target named “${targetName}” already exists.` });
      }
      throw err;
    } finally {
      client.release();
    }

    await logActivity(db, { kind: 'quality-pack', message: `Synced Quality Target “${targetName}” with ${pack.name} (${pack.version})` });
    publish('activity', { kind: 'quality-pack', targetId });
    return { ok: true, targetId, targetName, packId: pack.id, version: pack.version };
  });

  /** Interactive Release Debugger: paste any release name and see parsed facts, acceptance verdict, matches, rejections & upgrade check. */
  app.post<{
    Params: { id: string };
    Body: {
      releaseTitle: string;
      sizeGb?: number;
      runtimeMinutes?: number;
      originalLanguage?: string;
      currentTitle?: string;
      currentSizeGb?: number;
      seeders?: number;
      indexer?: string;
    };
  }>('/api/quality-targets/:id/test-release', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object',
        required: ['releaseTitle'],
        additionalProperties: false,
        properties: {
          releaseTitle: { type: 'string', minLength: 1, maxLength: 500 },
          sizeGb: { type: 'number', minimum: 0, maximum: 500 },
          runtimeMinutes: { type: 'integer', minimum: 1, maximum: 2000 },
          originalLanguage: { type: 'string', maxLength: 40 },
          currentTitle: { type: 'string', maxLength: 500 },
          currentSizeGb: { type: 'number', minimum: 0, maximum: 500 },
          seeders: { type: 'integer', minimum: 0, maximum: 100000 },
          indexer: { type: 'string', maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    const { rows: [t] } = await db.query<{ id: string; name: string; config: QualityTarget }>(
      `select id, name, config from quality_target where id = $1`,
      [req.params.id],
    );
    if (!t) return reply.code(404).send({ error: 'Quality target not found' });

    const parsed = parse(req.body.releaseTitle);
    const candidate = {
      release: parsed,
      title: req.body.releaseTitle,
      sizeBytes: req.body.sizeGb !== undefined ? Math.round(req.body.sizeGb * 1024 * 1024 * 1024) : undefined,
      seeders: req.body.seeders,
      ...(req.body.indexer?.trim() ? { indexer: req.body.indexer.trim() } : {}),
    };
    const current = req.body.currentTitle
      ? {
          release: parse(req.body.currentTitle),
          title: req.body.currentTitle,
          sizeBytes: req.body.currentSizeGb !== undefined ? Math.round(req.body.currentSizeGb * 1024 * 1024 * 1024) : undefined,
        }
      : undefined;

    const opts = await engineOptions(db);
    // When testing with an explicit seeder count and no specific indexer name, apply the strictest configured minimumSeeders if any.
    let limits: NonNullable<Parameters<typeof evaluate>[2]>['limits'] = opts.limits;
    if (req.body.seeders !== undefined && !candidate.indexer && limits.minimumSeeders && typeof limits.minimumSeeders === 'object') {
      const mins = Object.values(limits.minimumSeeders).filter((n) => n > 0);
      if (mins.length) limits = { ...limits, minimumSeeders: Math.max(...mins) };
    }
    const ctx = {
      ...opts,
      limits,
      runtimeMinutes: req.body.runtimeMinutes ?? (parsed.season !== undefined ? 45 : 120),
      originalLanguage: req.body.originalLanguage,
      current,
    };
    const evaluation = evaluate(candidate, t.config, ctx);
    const wouldUpgrade = current ? isUpgrade(current, candidate, t.config, ctx) : null;

    return {
      targetId: t.id,
      targetName: t.name,
      parsed,
      evaluation,
      wouldUpgrade,
    };
  });
}
