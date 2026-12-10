// TRaSH Guides & Community Quality Rule Packs (built-in Recyclarr replacement)
// + Interactive "Test any release name" debugger against any Quality Target.
import type { Aggregator } from '@muse/cache';
import { parse } from '@muse/parser';
import { evaluate, isUpgrade, type QualityTarget } from '@muse/quality';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { engineOptions } from './acquire.ts';
import { can } from './auth.ts';
import { logActivity } from './jobs.ts';

export const BUILTIN_PACKS_VERSION = '2026.12.1';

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

const BANNED_LQ_GROUPS = [
  'YTS', 'YIFY', 'PSA', 'MeGusta', 'BONE', 'd3g', 'x0r', 'STUTTERSHIT', 'EVO',
  'ION10', 'RARBG', 'BRSHNKV', 'RMTeam', 'H264-FGT', 'FGT', 'SWTYBLZ',
];

const NO_PIRATED_SOURCES = { telesync: 'never', cam: 'never' } as const;

const COMMON_VIDEO_TRAP_RULES: NonNullable<QualityTarget['customRules']> = [
  { pattern: '\\b(?:BDMV|BR-?DISK|BDISO|DVD-?R|COMPLETE\\.?BLURAY)\\b', rule: 'never', label: 'Block raw disc images (BR-DISK)' },
  { pattern: '\\b(?:3D|HSBS|SBS|H-?OU|Half-?OU)\\b', rule: 'never', label: 'Block 3D encodes' },
  { pattern: '\\b(?:AI[\\s._-]?Upscal|Upscaled)\\b', rule: 'never', label: 'Block AI upscales' },
  { pattern: '\\b(?:DV|DoVi|Dolby[\\s._-]?Vision)\\b(?!.*HDR)', rule: 'avoid', label: 'Avoid DV-only without HDR10 fallback' },
];

export const BUILTIN_QUALITY_PACKS: readonly QualityPack[] = [
  {
    id: 'trash-4k-remux-hdr',
    name: 'TRaSH 4K Remux HDR/DV',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: 'Reference-grade 4K Blu-ray remuxes with lossless audio and HDR/DV safety.',
    description: 'Prioritizes untouched 2160p Remux releases with Dolby Vision + HDR10 fallback and lossless TrueHD Atmos / DTS-HD MA audio from top-tier remux groups while blocking LQ, 3D, upscales, and raw BR-DISK dumps.',
    highlights: ['2160p Remux + Bluray', 'TrueHD Atmos / DTS-HD MA', 'DV w/ HDR10 guard', 'Tier-1 Remux groups'],
    target: {
      name: 'TRaSH 4K Remux HDR/DV',
      kind: 'video',
      resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
      sources: { remux: 'prefer', bluray: 'prefer', webdl: 'prefer', webrip: 'avoid', hdtv: 'never', dvd: 'never', ...NO_PIRATED_SOURCES },
      hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', sdr: 'avoid' },
      videoCodecs: { h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { atmos: 'prefer', truehd: 'prefer', 'dts-x': 'prefer', 'dts-hd-ma': 'prefer', ddp: 'prefer' },
      languages: { original: 'prefer' },
      groups: {
        trusted: ['FraMeSToR', 'EPSiLON', 'BHDStudio', 'CiNEPHiLES', 'DON', 'ZQ', 'NTb', 'FLUX', 'KRaLiMaRKo', 'decibeL', 'PmP'],
        blocked: BANNED_LQ_GROUPS,
      },
      sizeMbPerHour: { min: 4000, prefer: 'larger' },
      upgrade: { until: { resolution: '2160p', source: 'remux' }, stopAfterDays: 180 },
      delay: { minutes: 120 },
      criteriaOrder: ['resolution', 'source', 'hdr', 'audio', 'releaseGroup', 'edition', 'customRules', 'videoCodec', 'language', 'streamingService', 'indexer', 'size'],
      customRules: [
        ...COMMON_VIDEO_TRAP_RULES,
        { pattern: '\\bIMAX(?:[\\s._-]?Enhanced)?\\b', rule: 'prefer', label: 'Prefer IMAX Enhanced' },
        { pattern: '\\bHybrid\\b', rule: 'prefer', label: 'Prefer Hybrid DV+HDR10 releases' },
      ],
    },
  },
  {
    id: 'trash-4k-webdl',
    name: 'TRaSH 4K Streaming (WEB-DL)',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: 'Crisp 4K HDR/DV streaming releases without 70 GB remux storage overhead.',
    description: 'Targets 2160p WEB-DL and Bluray encodes from top streaming services (ATVP, AMZN, DSNP, NF, MAX) with Dolby Digital Plus Atmos / TrueHD while rejecting remuxes, LQ groups, and DV-only traps.',
    highlights: ['2160p WEB-DL / Bluray', 'ATVP / AMZN / DSNP / NF', 'No 70GB remux bloat', 'Blocks LQ & 3D'],
    target: {
      name: 'TRaSH 4K Streaming (WEB-DL)',
      kind: 'video',
      resolutions: { '2160p': 'prefer', '1080p': 'prefer', '720p': 'never', '576p': 'never', '480p': 'never' },
      sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', remux: 'never', hdtv: 'never', dvd: 'never', ...NO_PIRATED_SOURCES },
      hdr: { dv: 'prefer', hdr10plus: 'prefer', hdr10: 'prefer', hdr: 'prefer', sdr: 'avoid' },
      videoCodecs: { h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { atmos: 'prefer', ddp: 'prefer', truehd: 'prefer', 'dts-hd-ma': 'prefer', dd: 'prefer' },
      streamingServices: { ATVP: 'prefer', AMZN: 'prefer', DSNP: 'prefer', NF: 'prefer', MAX: 'prefer', HMAX: 'prefer', PCOK: 'prefer' },
      languages: { original: 'prefer' },
      groups: {
        trusted: ['FLUX', 'NTb', 'CMRG', 'BYNDR', 'SiC', 'NTG', 'KITSUNE', 'EDITH', 'playWEB', 'DON'],
        blocked: BANNED_LQ_GROUPS,
      },
      sizeMbPerHour: { min: 1500, max: 14000 },
      upgrade: { until: { resolution: '2160p', source: 'webdl' }, stopAfterDays: 90 },
      delay: { minutes: 90 },
      criteriaOrder: ['resolution', 'hdr', 'source', 'streamingService', 'releaseGroup', 'audio', 'customRules', 'videoCodec', 'language', 'edition', 'indexer', 'size'],
      customRules: [
        ...COMMON_VIDEO_TRAP_RULES,
        { pattern: '\\bIMAX(?:[\\s._-]?Enhanced)?\\b', rule: 'prefer', label: 'Prefer IMAX Enhanced' },
      ],
    },
  },
  {
    id: 'trash-1080p-webdl',
    name: 'TRaSH 1080p Streaming & Bluray',
    version: BUILTIN_PACKS_VERSION,
    category: 'movies-tv',
    tagline: 'Daily-driver 1080p profile for fast Direct Play across every TV and mobile client.',
    description: 'Balances picture quality and storage with trusted 1080p WEB-DL and Bluray releases, top streaming sources, DDP/AC3 Direct-Play audio, and strict LQ/cam/BR-DISK blocking.',
    highlights: ['1080p WEB-DL + Bluray', 'Direct-Play friendly audio', 'Trusted WEB groups', 'Blocks LQ & cams'],
    target: {
      name: 'TRaSH 1080p Streaming & Bluray',
      kind: 'video',
      resolutions: { '1080p': 'prefer', '720p': 'prefer', '2160p': 'never', '576p': 'never', '480p': 'never' },
      sources: { webdl: 'prefer', bluray: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'avoid', dvd: 'never', remux: 'never', ...NO_PIRATED_SOURCES },
      videoCodecs: { h264: 'prefer', h265: 'prefer', av1: 'prefer', xvid: 'never' },
      audio: { ddp: 'prefer', atmos: 'prefer', dd: 'prefer', aac: 'prefer', 'dts-hd-ma': 'prefer' },
      streamingServices: { ATVP: 'prefer', AMZN: 'prefer', DSNP: 'prefer', NF: 'prefer', MAX: 'prefer', HMAX: 'prefer', HULU: 'prefer' },
      languages: { original: 'prefer' },
      groups: {
        trusted: ['NTb', 'FLUX', 'CMRG', 'NTG', 'SiC', 'BYNDR', 'NOSiViD', 'playWEB', 'SMURF', 'DON', 'EbP', 'D-Z0N3'],
        blocked: BANNED_LQ_GROUPS,
      },
      sizeMbPerHour: { min: 450, max: 4500 },
      upgrade: { until: { resolution: '1080p', source: 'webdl' }, stopAfterDays: 30 },
      delay: { minutes: 60 },
      criteriaOrder: ['resolution', 'source', 'releaseGroup', 'streamingService', 'audio', 'customRules', 'videoCodec', 'language', 'hdr', 'edition', 'indexer', 'size'],
      customRules: COMMON_VIDEO_TRAP_RULES,
    },
  },
  {
    id: 'trash-anime-dual',
    name: 'TRaSH Anime Dual-Audio & Fansubs',
    version: BUILTIN_PACKS_VERSION,
    category: 'anime',
    tagline: 'Bluray/WEB-DL anime with Dual-Audio preference, trusted fansub groups, and hardsub blocking.',
    description: 'Built for seasonal and completed anime libraries: prioritizes trusted fansub & Blu-ray encode groups (SubsPlease, Erai-raws, EMBER, Judas, MTBB, GJM), prefers Dual-Audio and Uncensored releases, and blocks hardsubs and low-quality mini-encodes.',
    highlights: ['Dual-Audio + Original JP', 'SubsPlease / Erai-raws / EMBER', 'Prefers Uncensored', 'Blocks hardsubs & dub-only'],
    target: {
      name: 'TRaSH Anime Dual-Audio & Fansubs',
      kind: 'video',
      resolutions: { '1080p': 'prefer', '2160p': 'prefer', '720p': 'prefer', '576p': 'never', '480p': 'never' },
      sources: { bluray: 'prefer', webdl: 'prefer', webrip: 'prefer', web: 'prefer', hdtv: 'avoid', dvd: 'avoid', ...NO_PIRATED_SOURCES },
      videoCodecs: { h265: 'prefer', h264: 'prefer', av1: 'prefer', xvid: 'never' },
      languages: { dual: 'prefer', original: 'prefer' },
      groups: {
        trusted: ['SubsPlease', 'Erai-raws', 'EMBER', 'Judas', 'ASW', 'MTBB', 'GJM', 'Kaleido', 'SCY', 'Beatrice-Raws', 'Vodes', 'SSA', 'ToonsHub'],
        blocked: ['YTS', 'YIFY', 'PSA', 'MeGusta', 'BONE', 'HorribleSubs'],
      },
      sizeMbPerHour: { max: 8000 },
      upgrade: { until: { resolution: '1080p', source: 'bluray' }, stopAfterDays: 180 },
      criteriaOrder: ['resolution', 'source', 'releaseGroup', 'customRules', 'language', 'videoCodec', 'audio', 'hdr', 'streamingService', 'edition', 'indexer', 'size'],
      customRules: [
        ...COMMON_VIDEO_TRAP_RULES,
        { pattern: '\\bDual[\\s._-]?Audio\\b', rule: 'prefer', label: 'Prefer Dual-Audio' },
        { pattern: '\\bUncensored\\b', rule: 'prefer', label: 'Prefer Uncensored' },
        { pattern: '\\b(?:Hardsub|Hardcoded|HS)\\b', rule: 'never', label: 'Block hardsubbed releases' },
        { pattern: '\\b(?:Dub|Dubbed)\\b(?!.*Dual)', rule: 'avoid', label: 'Avoid English-dub-only without Dual-Audio' },
      ],
    },
  },
  {
    id: 'trash-hires-music',
    name: 'Audiophile Lossless & Hi-Res Music',
    version: BUILTIN_PACKS_VERSION,
    category: 'music',
    tagline: '24-bit Hi-Res and 16-bit FLAC/ALAC masters, rejecting lossy transcodes and bootlegs.',
    description: 'Prefers 24-bit and 16-bit lossless WEB/CD masters in FLAC, ALAC, or WAV while avoiding vinyl rips/bootlegs and blocking low-bitrate MP3s.',
    highlights: ['FLAC 24-bit > FLAC 16-bit', 'WEB & CD masters', 'Blocks lossy MP3s', 'Avoids bootlegs'],
    target: {
      name: 'Audiophile Lossless & Hi-Res Music',
      kind: 'music',
      audio: {
        'flac-24bit': 'prefer', flac: 'prefer', alac: 'prefer', wav: 'prefer',
        'mp3-320': 'never', 'mp3-v0': 'never', 'mp3-256': 'never', 'mp3-192': 'never', 'mp3-128': 'never',
      },
      sizeMbPerHour: { min: 150 },
      upgrade: { until: { audio: 'flac-24bit' }, stopAfterDays: 60 },
      criteriaOrder: ['audio', 'customRules', 'releaseGroup', 'indexer', 'size'],
      customRules: [
        { pattern: '\\b(?:24[\\s._-]?bit|Hi-?Res|24-?(?:96|192|88|48))\\b', rule: 'prefer', label: 'Prefer 24-bit Hi-Res masters' },
        { pattern: '\\b(?:WEB|CD)\\b', rule: 'prefer', label: 'Prefer clean WEB/CD sources' },
        { pattern: '\\b(?:Bootleg|Cassette|Radio[\\s._-]?Rip)\\b', rule: 'never', label: 'Block bootlegs & radio rips' },
        { pattern: '\\bVinyl\\b', rule: 'avoid', label: 'Avoid noisy vinyl rips when digital exists' },
      ],
    },
  },
];

export type PackDiffEntry = {
  field: string;
  before: unknown;
  after: unknown;
};

/** Computes human-readable field-level differences between an existing Quality Target and an incoming Quality Pack. */
export function diffQualityTargets(current: QualityTarget | null, incoming: QualityTarget): PackDiffEntry[] {
  const keys: (keyof QualityTarget)[] = [
    'resolutions', 'sources', 'hdr', 'videoCodecs', 'audio', 'languages',
    'streamingServices', 'editions', 'groups', 'sizeMbPerHour', 'upgrade', 'delay', 'criteriaOrder', 'customRules',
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

/** Loads quality packs from the Aggregator API first, falling back cleanly to the built-in curated registry. */
export async function fetchQualityPacks(agg?: Aggregator): Promise<{ source: 'aggregator' | 'builtin'; version: string; packs: QualityPack[] }> {
  if (agg) {
    const remote = await agg.qualityPacks<{ version: string; packs: QualityPack[] }>().catch(() => undefined);
    if (remote && Array.isArray(remote.packs) && remote.packs.length > 0) {
      return { source: 'aggregator', version: remote.version || BUILTIN_PACKS_VERSION, packs: remote.packs };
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
    const diffs = diffQualityTargets(existing?.config ?? null, incoming);
    return {
      pack: { id: pack.id, name: pack.name, version: pack.version },
      mode: existing ? 'update' : 'create',
      targetId: existing?.id ?? null,
      targetName: incoming.name,
      changedFields: diffs.length,
      diffs,
    };
  });

  /** Apply a TRaSH quality pack to create a new Quality Target or sync an existing one. */
  app.post<{ Params: { id: string }; Body?: { targetId?: string; name?: string; setDefault?: boolean } }>('/api/quality-packs/:id/apply', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 80 } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          targetId: { type: 'string', format: 'uuid' },
          name: { type: 'string', minLength: 1, maxLength: 80 },
          setDefault: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) return reply.code(403).send({ error: 'Only admins can apply quality packs' });
    const catalog = await fetchQualityPacks(agg);
    const pack = catalog.packs.find((p) => p.id === req.params.id);
    if (!pack) return reply.code(404).send({ error: 'Quality pack not found' });

    let targetId = req.body?.targetId ?? null;
    let targetName = req.body?.name?.trim() || pack.target.name;
    const config: QualityTarget = { ...structuredClone(pack.target), name: targetName };

    if (targetId) {
      const { rows: [cur] } = await db.query<{ id: string; name: string }>(`select id, name from quality_target where id = $1`, [targetId]);
      if (!cur) return reply.code(404).send({ error: 'Quality target not found' });
      targetName = req.body?.name?.trim() || cur.name;
      config.name = targetName;
      await db.query(`update quality_target set name = $2, config = $3, updated_at = now() where id = $1`, [targetId, targetName, JSON.stringify(config)]);
    } else {
      const { rows: [dup] } = await db.query<{ id: string }>(`select id from quality_target where name = $1`, [targetName]);
      if (dup) {
        targetId = dup.id;
        await db.query(`update quality_target set config = $2, updated_at = now() where id = $1`, [targetId, JSON.stringify(config)]);
      } else {
        const { rows: [created] } = await db.query<{ id: string }>(
          `insert into quality_target (name, config) values ($1, $2) returning id`,
          [targetName, JSON.stringify(config)],
        );
        targetId = created!.id;
      }
    }

    if (req.body?.setDefault) {
      await db.query(`update quality_target set is_default = (id = $1)`, [targetId]);
    }

    await db.query(
      `insert into quality_pack_sync (target_id, pack_id, pack_version, synced_at) values ($1, $2, $3, now())
       on conflict (target_id) do update set pack_id = excluded.pack_id, pack_version = excluded.pack_version, synced_at = now()`,
      [targetId, pack.id, pack.version],
    );
    await logActivity(db, { kind: 'quality-pack', message: `Synced Quality Target “${targetName}” with ${pack.name} (${pack.version})` });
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
    };
    const current = req.body.currentTitle
      ? {
          release: parse(req.body.currentTitle),
          title: req.body.currentTitle,
          sizeBytes: req.body.currentSizeGb !== undefined ? Math.round(req.body.currentSizeGb * 1024 * 1024 * 1024) : undefined,
        }
      : undefined;

    const opts = await engineOptions(db);
    const ctx = {
      ...opts,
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
