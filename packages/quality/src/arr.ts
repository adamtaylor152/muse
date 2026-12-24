// Sonarr/Radarr import: translate a v3 quality profile + custom formats into a Quality Target.
// Clean room: quality and enum IDs below were written from the apps' public API output
// (/api/v3/qualityprofile, /api/v3/qualitydefinition, /api/v3/customformat), not their source.
import type { Resolution, Source } from '@muse/parser';
import type { CriterionKey, CustomRule, IndexerFlag, QualityTarget, Rule, Rules } from './target.ts';
import { DEFAULT_ORDER } from './target.ts';
import { compilePattern } from './engine.ts';

export type ArrApp = 'sonarr' | 'radarr';
type ArrQuality = { id: number; name?: string };
export type ArrProfileItem = { id?: number; name?: string; quality?: ArrQuality; items?: ArrProfileItem[]; allowed: boolean };
export type ArrQualityProfile = {
  name: string;
  upgradeAllowed?: boolean;
  cutoff?: number;
  items: ArrProfileItem[];
  minFormatScore?: number;
  formatItems?: { format: number; name?: string; score: number }[];
  /** Radarr only. */
  language?: { id: number; name?: string };
};
export type ArrSpecification = {
  name?: string;
  implementation: string;
  negate?: boolean;
  required?: boolean;
  fields: { name: string; value: unknown }[] | Record<string, unknown>;
};
export type ArrCustomFormat = { id: number; name: string; specifications: ArrSpecification[] };
/** Sizes are MB per minute; maxSize null (or ≥ 1000) means unlimited. */
export type ArrQualityDefinition = { quality: ArrQuality; minSize?: number | null; maxSize?: number | null };

export type ArrImport = {
  target: QualityTarget;
  /** Things that could not be expressed as target controls, for the user to review. */
  unmapped: { name: string; specs: unknown[] }[];
  /** Approximations made during the import. */
  notes: string[];
};

type Q = [Resolution, Source];
const SHARED: Record<number, Q> = {
  1: ['480p', 'hdtv'], 2: ['480p', 'dvd'], 3: ['1080p', 'webdl'], 4: ['720p', 'hdtv'], 5: ['720p', 'webdl'],
  6: ['720p', 'bluray'], 7: ['1080p', 'bluray'], 8: ['480p', 'webdl'], 9: ['1080p', 'hdtv'], 10: ['1080p', 'hdtv'],
  12: ['480p', 'webrip'], 14: ['720p', 'webrip'], 15: ['1080p', 'webrip'], 16: ['2160p', 'hdtv'],
  17: ['2160p', 'webrip'], 18: ['2160p', 'webdl'], 19: ['2160p', 'bluray'],
};
// IDs 13 and 20-22 mean different things in each app.
const QUALITIES: Record<ArrApp, Record<number, Q>> = {
  sonarr: { ...SHARED, 13: ['480p', 'bluray'], 20: ['1080p', 'remux'], 21: ['2160p', 'remux'], 22: ['576p', 'bluray'] },
  radarr: {
    ...SHARED, 20: ['480p', 'bluray'], 21: ['576p', 'bluray'], 23: ['480p', 'dvd'], 24: ['480p', 'cam'], 25: ['480p', 'cam'],
    26: ['480p', 'telesync'], 27: ['480p', 'telesync'], 28: ['480p', 'dvd'], 29: ['480p', 'dvd'],
    30: ['1080p', 'remux'], 31: ['2160p', 'remux'],
  },
};
// SourceSpecification enum values.
const SOURCES: Record<ArrApp, Record<number, Source>> = {
  sonarr: { 1: 'hdtv', 2: 'hdtv', 3: 'webdl', 4: 'webrip', 5: 'dvd', 6: 'bluray', 7: 'remux' },
  radarr: { 1: 'cam', 2: 'telesync', 3: 'telesync', 4: 'cam', 5: 'dvd', 6: 'hdtv', 7: 'webdl', 8: 'webrip', 9: 'bluray' },
};
const RESOLUTIONS: Record<number, Resolution> = { 480: '480p', 576: '576p', 720: '720p', 1080: '1080p', 2160: '2160p' };
// LanguageSpecification / profile language IDs (shared by both apps).
const LANGUAGES: Record<number, string> = {
  [-2]: 'original', 1: 'english', 2: 'french', 3: 'spanish', 4: 'german', 5: 'italian', 6: 'danish', 7: 'dutch',
  8: 'japanese', 9: 'icelandic', 10: 'chinese', 11: 'russian', 12: 'polish', 13: 'vietnamese', 14: 'swedish',
  15: 'norwegian', 16: 'finnish', 17: 'turkish', 18: 'portuguese', 19: 'flemish', 20: 'greek', 21: 'korean',
};
const FLAGS: Record<ArrApp, Record<number, IndexerFlag>> = {
  sonarr: { 1: 'freeleech', 2: 'halfleech', 4: 'doubleupload', 8: 'internal', 16: 'scene' },
  radarr: { 1: 'freeleech', 2: 'halfleech', 4: 'doubleupload', 8: 'golden', 16: 'approved', 32: 'internal', 64: 'scene' },
};

// Release-title regexes are fingerprinted by which known tags they match, never by reading them.
type RuleCat = 'resolutions' | 'sources' | 'hdr' | 'videoCodecs' | 'audio' | 'languages' | 'streamingServices' | 'editions' | 'indexerFlags';
type Concept =
  | { cat: RuleCat; value: string }
  | { cat: 'groups'; value: string }
  | { cat: 'builtin'; value: string }
  | { cat: 'size'; min: number; max: number };
const PROBES: [RuleCat | 'builtin', string, string[]][] = [
  ['hdr', 'dv', ['DV', 'DoVi', 'Dolby.Vision']], ['hdr', 'hdr10plus', ['HDR10+', 'HDR10Plus']], ['hdr', 'hdr10', ['HDR10']],
  ['hdr', 'hdr', ['HDR']], ['hdr', 'hlg', ['HLG']],
  ['videoCodecs', 'h265', ['x265', 'HEVC', 'H.265']], ['videoCodecs', 'h264', ['x264', 'H.264', 'AVC']],
  ['videoCodecs', 'av1', ['AV1']], ['videoCodecs', 'xvid', ['XviD']],
  ['audio', 'atmos', ['Atmos']], ['audio', 'truehd', ['TrueHD']], ['audio', 'dts-x', ['DTS-X']], ['audio', 'dts-hd-ma', ['DTS-HD.MA']],
  ['audio', 'dts', ['DTS']], ['audio', 'ddp', ['DDP5.1', 'EAC3']], ['audio', 'dd', ['AC3']], ['audio', 'aac', ['AAC']],
  ['audio', 'flac', ['FLAC']], ['audio', 'opus', ['Opus']], ['audio', 'pcm', ['LPCM']],
  ['streamingServices', 'AMZN', ['AMZN', 'Amazon']], ['streamingServices', 'NF', ['NF', 'Netflix']], ['streamingServices', 'DSNP', ['DSNP', 'DisneyPlus']],
  ['streamingServices', 'ATVP', ['ATVP']], ['streamingServices', 'HMAX', ['HMAX']], ['streamingServices', 'MAX', ['MAX']],
  ['streamingServices', 'HULU', ['HULU']], ['streamingServices', 'PCOK', ['PCOK']], ['streamingServices', 'PMTP', ['PMTP']],
  ['streamingServices', 'CRAV', ['CRAV']], ['streamingServices', 'STAN', ['STAN']], ['streamingServices', 'CR', ['CR', 'Crunchyroll']],
  ['editions', "Director's Cut", ["Directors.Cut", "Director's.Cut"]], ['editions', 'Extended', ['Extended']],
  ['editions', 'Unrated', ['Unrated']], ['editions', 'Theatrical', ['Theatrical']], ['editions', 'Remastered', ['Remastered']],
  ['editions', 'IMAX', ['IMAX']], ['editions', 'Criterion', ['Criterion']],
  ['sources', 'remux', ['Remux']], ['sources', 'webdl', ['WEB-DL']], ['sources', 'webrip', ['WEBRip']], ['sources', 'hdtv', ['HDTV']],
  ['sources', 'bluray', ['BluRay']], ['sources', 'dvd', ['DVDRip']], ['sources', 'cam', ['CAMRip']], ['sources', 'telesync', ['TELESYNC']],
  ['resolutions', '2160p', ['2160p', '4K', 'UHD']], ['resolutions', '1080p', ['1080p']], ['resolutions', '720p', ['720p']],
  ['resolutions', '480p', ['480p']],
  ['languages', 'french', ['FRENCH', 'TRUEFRENCH']], ['languages', 'german', ['GERMAN']], ['languages', 'multi', ['MULTi']],
  ['builtin', 'proper', ['PROPER', 'REPACK']],
];
const probe = (token: string) => `Some.Title.2020.${token}-XYZQ`;

function field(spec: ArrSpecification, name: string): unknown {
  return Array.isArray(spec.fields) ? spec.fields.find((f) => f.name === name)?.value : spec.fields[name];
}

/** Pulls names out of a plain alternation like `^(GroupA|GroupB)$` or `-(A|B)$`; undefined if it's real regex. */
function literalNames(pattern: string): string[] | undefined {
  const inner = pattern.replace(/^\(\?i\)/, '').replace(/^\^|\$$/g, '').replace(/^(?:\\-|-)/, '').replace(/\\b/g, '')
    .replace(/^\((?:\?:)?(.*)\)$/, '$1');
  if (!/^[A-Za-z0-9_|.\- ]+$/.test(inner)) return undefined;
  const names = inner.split('|').map((s) => s.trim()).filter(Boolean);
  return names.length ? names : undefined;
}

function fingerprintTitle(pattern: string): Concept[] | undefined {
  const re = compilePattern(pattern);
  if (!re || re.test(probe('Plain'))) return undefined;
  const hits = PROBES.filter(([, , tokens]) => tokens.some((t) => re.test(probe(t))));
  if (hits.length) {
    if (new Set(hits.map(([cat]) => cat)).size > 1) return undefined;
    return hits.map(([cat, value]) => ({ cat, value }) as Concept);
  }
  // A literal list anchored at the end/after a dash is a release group list.
  const anchored = /\$$/.test(pattern) || /^(?:\(\?i\))?\\?-/.test(pattern);
  const names = anchored ? literalNames(pattern) : undefined;
  return names?.map((value) => ({ cat: 'groups', value }));
}

function fingerprint(app: ArrApp, spec: ArrSpecification): Concept[] | undefined {
  const value = field(spec, 'value');
  switch (spec.implementation) {
    case 'ResolutionSpecification': {
      const res = RESOLUTIONS[Number(value)];
      return res ? [{ cat: 'resolutions', value: res }] : undefined;
    }
    case 'SourceSpecification': {
      const src = SOURCES[app][Number(value)];
      return src ? [{ cat: 'sources', value: src }] : undefined;
    }
    case 'QualityModifierSpecification': // Radarr: 5 = remux
      return Number(value) === 5 ? [{ cat: 'sources', value: 'remux' }] : undefined;
    case 'ReleaseTitleSpecification':
      return typeof value === 'string' ? fingerprintTitle(value) : undefined;
    case 'ReleaseGroupSpecification': {
      const names = typeof value === 'string' ? literalNames(value) : undefined;
      return names?.map((v) => ({ cat: 'groups', value: v }));
    }
    case 'LanguageSpecification': {
      const lang = LANGUAGES[Number(value)];
      return lang && !field(spec, 'exceptLanguage') ? [{ cat: 'languages', value: lang }] : undefined;
    }
    case 'IndexerFlagSpecification': {
      const flag = FLAGS[app][Number(value)];
      return flag ? [{ cat: 'indexerFlags', value: flag }] : undefined;
    }
    case 'SizeSpecification':
      return [{ cat: 'size', min: Number(field(spec, 'min') ?? 0), max: Number(field(spec, 'max') ?? 0) }];
    default:
      return undefined;
  }
}

/** Arr `required` + `negate` title specs become one JS pattern with lookaheads. */
function combinedPattern(specs: ArrSpecification[]): string | undefined {
  const part = (s: ArrSpecification) => {
    const p = String(field(s, 'value') ?? '').replace(/^\(\?i\)/, '');
    return s.negate ? `(?!.*(?:${p}))` : `(?=.*(?:${p}))`;
  };
  const required = specs.filter((s) => s.required).map(part);
  const optional = specs.filter((s) => !s.required).map((s) => (s.negate ? part(s) : `.*(?:${String(field(s, 'value') ?? '').replace(/^\(\?i\)/, '')})`));
  const pattern = `^${required.join('')}${optional.length ? `(?=${optional.map((o) => `(?:${o})`).join('|')})` : ''}`;
  return compilePattern(pattern) ? pattern : undefined;
}

function scoreRule(score: number, required: boolean, negate: boolean): Rule | undefined {
  if (negate) return score >= 1000 || required ? 'never' : score > 0 ? 'avoid' : score < 0 ? 'prefer' : undefined;
  if (score <= -1000) return 'never';
  if (score < 0) return 'avoid';
  if (required) return 'must';
  return score > 0 ? 'prefer' : undefined;
}

const qualityName = (q?: ArrQuality) => q?.name ?? `quality ${q?.id}`;

export function fromArrProfile(input: {
  app: ArrApp;
  profile: ArrQualityProfile;
  customFormats: ArrCustomFormat[];
  qualityDefinitions?: ArrQualityDefinition[];
}): ArrImport {
  const { app, profile, customFormats, qualityDefinitions } = input;
  const table = QUALITIES[app];
  const unmapped: ArrImport['unmapped'] = [];
  const notes: string[] = [];
  const target: QualityTarget = { name: profile.name, kind: 'video', criteriaOrder: [...DEFAULT_ORDER] };

  // Quality list: items run lowest → highest priority; groups share their parent's `allowed`.
  const flat = profile.items.flatMap((item) =>
    item.quality ? [{ q: item.quality, allowed: item.allowed }] : (item.items ?? []).map((sub) => ({ q: sub.quality, allowed: item.allowed })));
  const known = flat.flatMap(({ q, allowed }) => {
    const pair = q ? table[q.id] : undefined;
    if (q && q.id !== 0 && !pair) unmapped.push({ name: `${qualityName(q)} has no MUSE equivalent`, specs: [q] });
    return pair ? [{ q: q!, pair, allowed }] : [];
  }).reverse();
  const resolutions: Rules<Resolution> = {};
  const sources: Rules<Source> = {};
  for (const { pair: [res, src] } of known.filter((k) => k.allowed)) {
    resolutions[res] ??= 'prefer';
    sources[src] ??= 'prefer';
  }
  for (const { pair: [res, src] } of known) {
    resolutions[res] ??= 'never';
    sources[src] ??= 'never';
  }
  target.resolutions = resolutions;
  target.sources = sources;
  const leaky = known.filter((k) => !k.allowed && resolutions[k.pair[0]] === 'prefer' && sources[k.pair[1]] === 'prefer');
  if (leaky.length) unmapped.push({ name: 'Blocked quality combinations (resolution and source are allowed separately)', specs: leaky.map((k) => qualityName(k.q)) });

  // Cutoff → upgrade goal.
  if (profile.upgradeAllowed === false) target.upgrade = { stopAfterDays: 0 };
  else if (profile.cutoff !== undefined) {
    const item = profile.items.find((i) => i.quality?.id === profile.cutoff || (!i.quality && i.id === profile.cutoff));
    const pairs = (item?.quality ? [item.quality] : (item?.items ?? []).map((s) => s.quality))
      .flatMap((q) => (q && table[q.id] ? [table[q.id]!] : []));
    const order: Resolution[] = ['2160p', '1080p', '720p', '576p', '480p'];
    const srcRank = Object.keys(sources) as Source[];
    const best = pairs.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]) || srcRank.indexOf(a[1]) - srcRank.indexOf(b[1]))[0];
    if (best) target.upgrade = { until: { resolution: best[0], source: best[1] } };
  }

  // Quality definitions (MB per minute) → size budget per hour.
  const defs = (qualityDefinitions ?? []).filter((d) => known.some((k) => k.allowed && k.q.id === d.quality.id));
  if (defs.length) {
    const min = Math.min(...defs.map((d) => d.minSize ?? 0));
    const maxes = defs.map((d) => d.maxSize ?? Infinity).map((m) => (m >= 1000 ? Infinity : m));
    const max = Math.max(...maxes);
    target.sizeMbPerHour = {};
    if (min > 0) target.sizeMbPerHour.min = Math.round(min * 60);
    if (Number.isFinite(max)) target.sizeMbPerHour.max = Math.round(max * 60);
  }

  const lang = profile.language && LANGUAGES[profile.language.id];
  if (lang) target.languages = { [lang]: 'must' };

  // Custom formats.
  const byId = new Map(customFormats.map((cf) => [cf.id, cf]));
  const scored = (profile.formatItems ?? []).filter((f) => f.score !== 0 && byId.has(f.format));
  const totalPositive = scored.reduce((s, f) => s + Math.max(f.score, 0), 0);
  const minScore = profile.minFormatScore ?? 0;
  const pending: { cat: RuleCat; value: string; rule: Rule; score: number }[] = [];
  const customRules: CustomRule[] = [];
  const runtime = app === 'sonarr' ? 45 : 120;

  for (const { format, score } of scored) {
    const cf = byId.get(format)!;
    const specs = cf.specifications;
    const required = minScore > 0 && score > 0 && totalPositive - score < minScore;
    const sameKind = specs.every((s) => s.implementation === specs[0]?.implementation && !s.required && !s.negate);
    const concepts = specs.length === 1 || sameKind ? specs.map((s) => fingerprint(app, s)) : [];
    const negate = specs.length === 1 && !!specs[0]!.negate;
    const rule = scoreRule(score, required, negate);
    if (!rule) continue;

    if (concepts.length && concepts.every(Boolean)) {
      const flatConcepts = concepts.flat() as Concept[];
      let ok = true;
      for (const c of flatConcepts) {
        if (c.cat === 'builtin') continue;
        if (c.cat === 'groups') {
          const groups = (target.groups ??= {});
          if (rule === 'prefer' || rule === 'must') groups.trusted = [...(groups.trusted ?? []), c.value];
          else if (rule === 'never') groups.blocked = [...(groups.blocked ?? []), c.value];
          else ok = false;
        } else if (c.cat === 'size') {
          const toHour = (gb: number) => Math.round((gb * 1000) / (runtime / 60));
          const budget = (target.sizeMbPerHour ??= {});
          if (rule === 'must') {
            if (c.min > 0) budget.min = toHour(c.min);
            if (c.max > 0) budget.max = toHour(c.max);
          } else if (rule === 'never' && c.min > 0) budget.max = toHour(c.min);
          else if (rule === 'never' && c.max > 0) budget.min = toHour(c.max);
          else ok = false;
          if (ok) notes.push(`"${cf.name}" sizes were converted per hour assuming ${runtime}-minute runtimes`);
        } else pending.push({ cat: c.cat, value: c.value, rule, score });
      }
      if (ok) continue;
      unmapped.push({ name: cf.name, specs });
      continue;
    }

    const titleOnly = specs.length > 0 && specs.every((s) => s.implementation === 'ReleaseTitleSpecification');
    const pattern = titleOnly ? (specs.length === 1 && !negate ? String(field(specs[0]!, 'value')).replace(/^\(\?i\)/, '') : combinedPattern(specs)) : undefined;
    const custom = pattern && compilePattern(pattern) ? scoreRule(score, required, false) : undefined;
    if (pattern && custom) customRules.push({ pattern, rule: custom, label: cf.name });
    unmapped.push({ name: cf.name, specs });
  }

  // Higher arr scores sort earlier, so key order keeps the user's preference order.
  pending.sort((a, b) => b.score - a.score);
  for (const p of pending) {
    const rules = ((target[p.cat] as Rules | undefined) ?? {}) as Rules;
    if (rules[p.value] !== 'never') rules[p.value] = p.rule;
    (target as Record<RuleCat, Rules>)[p.cat] = rules;
  }
  if (customRules.length) target.customRules = customRules;
  if (pending.length || customRules.length) {
    // Arr ranks by custom format score inside each quality; keep quality first, then what formats touched.
    const touched = new Set<CriterionKey>(pending.map((p) => CAT_TO_CRITERION[p.cat]));
    target.criteriaOrder = ['resolution', 'source', ...DEFAULT_ORDER.filter((k) => touched.has(k) && k !== 'resolution' && k !== 'source'),
      ...(customRules.length ? ['customRules' as const] : []),
      ...DEFAULT_ORDER.filter((k) => !touched.has(k) && k !== 'resolution' && k !== 'source' && k !== 'customRules')];
  }
  return { target, unmapped, notes };
}

const CAT_TO_CRITERION: Record<RuleCat, CriterionKey> = {
  resolutions: 'resolution', sources: 'source', hdr: 'hdr', videoCodecs: 'videoCodec', audio: 'audio',
  languages: 'language', streamingServices: 'streamingService', editions: 'edition', indexerFlags: 'indexer',
};
