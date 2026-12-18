// Decision engine: judges releases against a Quality Target and explains why in plain words.
// Ranking is lexicographic over the target's criteria order, so no numeric score is ever shown.
import type { Release } from '@muse/parser';
import { parseMusic } from './music.ts';
import type {
  Candidate, Context, CriterionKey, CurrentFile, Evaluation, QualityTarget, Rule, Rules, UpgradeUntil,
} from './target.ts';
import { DEFAULT_ORDER } from './target.ts';

type RuleCriterion = 'resolution' | 'source' | 'hdr' | 'videoCodec' | 'audio' | 'language' | 'streamingService' | 'edition';
type Facts = Record<RuleCriterion, string[]>;

const RULE_FIELDS: Record<RuleCriterion, keyof QualityTarget> = {
  resolution: 'resolutions', source: 'sources', hdr: 'hdr', videoCodec: 'videoCodecs', audio: 'audio',
  language: 'languages', streamingService: 'streamingServices', edition: 'editions',
};
const isRuleCriterion = (k: CriterionKey): k is RuleCriterion => k in RULE_FIELDS;
const rulesFor = (t: QualityTarget, k: RuleCriterion) => t[RULE_FIELDS[k]] as Rules | undefined;

const NOUNS: Record<CriterionKey, string> = {
  resolution: 'resolution', source: 'source', hdr: 'HDR', videoCodec: 'video codec', audio: 'audio',
  language: 'language', streamingService: 'streaming service', edition: 'edition', releaseGroup: 'release group',
  indexer: 'indexer', customRules: 'custom rules', size: 'size',
};

const LABELS: Record<string, string> = {
  remux: 'Remux', bluray: 'Blu-ray', webdl: 'WEB-DL', webrip: 'WEBRip', web: 'WEB', hdtv: 'HDTV', dvd: 'DVD',
  telesync: 'Telesync', cam: 'Cam',
  dv: 'Dolby Vision', dvNoHdr: 'Dolby Vision Profile 5 (no HDR10)', hdr10plus: 'HDR10+', hdr10: 'HDR10', hdr: 'HDR', hlg: 'HLG', sdr: 'SDR',
  h265: 'H.265 (HEVC)', h264: 'H.264', av1: 'AV1', xvid: 'XviD', vc1: 'VC-1', mpeg2: 'MPEG-2',
  truehd: 'TrueHD', 'dts-hd-ma': 'DTS-HD MA', 'dts-x': 'DTS:X', 'dts-hd': 'DTS-HD', dts: 'DTS',
  ddp: 'Dolby Digital Plus', dd: 'Dolby Digital', aac: 'AAC', flac: 'FLAC', opus: 'Opus', pcm: 'PCM', mp3: 'MP3',
  atmos: 'Atmos', 'flac-24bit': '24-bit FLAC', alac: 'ALAC', wav: 'WAV', ogg: 'Ogg Vorbis',
  'mp3-320': 'MP3 320', 'mp3-v0': 'MP3 V0', 'mp3-256': 'MP3 256', 'mp3-v2': 'MP3 V2', 'mp3-192': 'MP3 192', 'mp3-128': 'MP3 128',
  original: 'original language', multi: 'multi-language', dual: 'dual audio',
  freeleech: 'freeleech', halfleech: 'half leech', doubleupload: 'double upload', internal: 'internal release',
  scene: 'scene release', golden: 'golden popcorn', approved: 'approved release',
};
/** Human label for a fact value ("webdl" → "WEB-DL", "french" → "French"). */
export function label(v: string): string {
  return LABELS[v] ?? (/^[a-z]/.test(v) ? v[0]!.toUpperCase() + v.slice(1) : v);
}
const describe = (values: string[]) => (values.length ? `is ${values.map(label).join(', ')}` : "doesn't say");

const LANG_CODES: Record<string, string> = {
  en: 'english', fr: 'french', de: 'german', es: 'spanish', it: 'italian', ja: 'japanese', ko: 'korean',
  hi: 'hindi', zh: 'chinese', pt: 'portuguese', ru: 'russian', nl: 'dutch', sv: 'swedish', pl: 'polish',
};
const normalizeLanguage = (l?: string) => (l ? (LANG_CODES[l.toLowerCase()] ?? l.toLowerCase()) : undefined);

const MUSIC_FORMATS = new Set<string>([
  'flac-24bit', 'flac', 'alac', 'wav',
  'mp3-320', 'mp3-v0', 'mp3-256', 'mp3-v2', 'mp3-192', 'mp3-128', 'mp3',
  'aac', 'opus', 'ogg',
]);

function expandProbedMusicFormat(format: string): string[] {
  const f = format.toLowerCase();
  if (f === 'flac-24bit') return ['flac-24bit', 'flac'];
  if (f.startsWith('mp3-')) return [f, 'mp3'];
  return [f];
}

function factsOf(release: Release, title: string, ctx: Context, probedMusicFormat?: string): Facts {
  const one = (v?: string) => (v ? [v] : []);
  // When ffprobe supplies an authoritative music format, replace filename-parsed music claims rather than unioning them.
  const audio = probedMusicFormat
    ? new Set<string>([
        ...expandProbedMusicFormat(probedMusicFormat),
        ...release.audioCodecs.filter((c) => !MUSIC_FORMATS.has(c.toLowerCase())),
      ])
    : new Set<string>([...parseMusic(title).formats, ...release.audioCodecs]);
  if (release.atmos) audio.add('atmos');

  // Untagged (or multi/dual) releases are assumed to carry the original language.
  const languages = new Set(release.languages);
  const spoken = release.languages.filter((l) => l !== 'multi' && l !== 'dual');
  const original = normalizeLanguage(ctx.originalLanguage);
  if (spoken.length < release.languages.length || !spoken.length || (original && spoken.includes(original))) {
    languages.add('original');
    if (original) languages.add(original);
  }
  const hdrValues: string[] = release.hdr.length ? [...release.hdr] : ['sdr'];
  const dvOnly = release.dvProfile5
    ?? (release.hdr.includes('dv')
      && !release.hdr.some((h) => h === 'hdr10' || h === 'hdr10plus' || h === 'hdr')
      && !/\b(?:p7|p8|profile[ ._-]?[78]|hybrid)\b/i.test(title));
  if (dvOnly && !hdrValues.includes('dvNoHdr')) hdrValues.push('dvNoHdr');
  return {
    resolution: one(release.resolution),
    source: one(release.source),
    hdr: hdrValues,
    videoCodec: one(release.videoCodec),
    audio: [...audio],
    language: [...languages],
    streamingService: one(release.streamingService),
    edition: one(release.edition),
  };
}

/** Score per criterion: avoid 0, neutral 1, Must/Prefer ≥ 3 (earlier key = higher). */
function judge(values: string[], rules: Rules | undefined) {
  const entries = Object.entries(rules ?? {}) as [string, Rule][];
  const lc = new Set(values.map((v) => v.toLowerCase()));
  const has = (k: string) => lc.has(k.toLowerCase());
  const keys = (...r: Rule[]) => entries.filter(([, x]) => r.includes(x)).map(([k]) => k);
  const positives = keys('must', 'prefer');
  const musts = keys('must');
  const avoided = keys('avoid').filter(has);
  const hitIndex = positives.findIndex(has);
  return {
    positives,
    musts,
    avoided,
    nevers: keys('never').filter(has),
    mustMissing: musts.length > 0 && !musts.some(has),
    hit: hitIndex >= 0 ? positives[hitIndex] : undefined,
    score: avoided.length ? 0 : hitIndex >= 0 ? 2 + positives.length - hitIndex : 1,
  };
}

const lowerIncludes = (list: string[] | undefined, v: string | undefined) =>
  !!v && !!list?.some((x) => x.toLowerCase() === v.toLowerCase());
const isTrusted = (group: string | undefined, t: QualityTarget) => lowerIncludes(t.groups?.trusted, group);

/** Safely compile a custom rule pattern; undefined if invalid or unreasonably long. */
export function compilePattern(pattern: string): RegExp | undefined {
  if (!pattern || pattern.length > 500) return undefined;
  try {
    return new RegExp(pattern.replace(/^\(\?i\)/, ''), 'i');
  } catch {
    return undefined;
  }
}

function meetsUntil(f: Facts, group: string | undefined, t: QualityTarget, until: UpgradeUntil | undefined = t.upgrade?.until): boolean {
  if (!until || !Object.values(until).some((v) => v !== undefined && v !== false)) return false;
  const reach = (k: RuleCriterion, goal?: string) => {
    if (goal === undefined) return true;
    const rules = rulesFor(t, k);
    const want = judge([goal], rules).score;
    return f[k].includes(goal) || (want > 1 && judge(f[k], rules).score >= want);
  };
  return reach('resolution', until.resolution) && reach('source', until.source) && reach('hdr', until.hdr)
    && reach('audio', until.audio) && (!until.trustedGroup || isTrusted(group, t));
}

const round1 = (n: number) => String(Math.round(n * 10) / 10);
const formatMb = (mb: number) => (mb >= 1000 ? `${round1(mb / 1000)} GB` : `${Math.round(mb)} MB`);
const formatMinutes = (m: number) => (m < 60 ? `${Math.round(m)} min` : `${round1(m / 60)} h`);
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s);
const UNKNOWN_SIZE = -1e9;

type Assessment = { rejections: string[]; matches: string[]; misses: string[]; sortKey: number[]; facts: Facts };

function assess(c: Candidate, t: QualityTarget, ctx: Context, probedMusicFormat?: string): Assessment {
  const r = c.release;
  const facts = factsOf(r, c.title, ctx, probedMusicFormat);
  const rejections: string[] = [];
  const misses: string[] = [];
  const found: Partial<Record<CriterionKey, string[]>> = {};
  const match = (k: CriterionKey, text: string) => (found[k] ??= []).push(text);
  const scores: Partial<Record<CriterionKey, number>> = {};
  const order = t.criteriaOrder.length ? t.criteriaOrder : DEFAULT_ORDER;

  for (const k of Object.keys(RULE_FIELDS) as RuleCriterion[]) {
    const j = judge(facts[k], rulesFor(t, k));
    for (const v of j.nevers) rejections.push(`This target never accepts ${label(v)}`);
    if (j.mustMissing) rejections.push(`Needs ${j.musts.map(label).join(' or ')} (this release ${describe(facts[k])})`);
    if (j.hit) match(k, label(j.hit));
    else if (j.positives.length && !j.mustMissing && !j.nevers.length && !j.avoided.length) misses.push(`Not ${j.positives.slice(0, 2).map(label).join(' or ')}`);
    for (const v of j.avoided) misses.push(`${label(v)}, which you'd rather avoid`);
    scores[k] = j.score;
  }

  const group = r.releaseGroup;
  if (lowerIncludes(t.groups?.blocked, group)) rejections.push(`From a blocked release group (${group})`);
  if (isTrusted(group, t)) match('releaseGroup', 'trusted group');
  scores.releaseGroup = isTrusted(group, t) ? 2 : 1;

  let indexerScore = 1;
  const ix = t.indexers;
  if (c.indexer) {
    if (ix?.allow?.length && !lowerIncludes(ix.allow, c.indexer)) rejections.push(`From ${c.indexer}, an indexer this target doesn't use`);
    if (lowerIncludes(ix?.prefer, c.indexer)) {
      indexerScore = 2;
      match('indexer', `preferred indexer (${c.indexer})`);
    } else if (lowerIncludes(ix?.avoid, c.indexer)) {
      indexerScore = 0;
      misses.push(`From ${c.indexer}, an indexer you'd rather avoid`);
    }
  }
  const flags = judge(c.flags ?? [], t.indexerFlags);
  for (const v of flags.nevers) rejections.push(`This target never accepts ${label(v)}s`);
  if (flags.mustMissing) rejections.push(`Needs a ${flags.musts.map(label).join(' or ')}`);
  if (flags.hit) match('indexer', label(flags.hit));
  scores.indexer = indexerScore + flags.score;

  let custom = 1;
  for (const rule of t.customRules ?? []) {
    const name = `"${rule.label ?? rule.pattern}"`;
    const re = compilePattern(rule.pattern);
    if (!re) {
      misses.push(`Custom rule ${name} has an invalid pattern and was skipped`);
      continue;
    }
    const hit = re.test(c.title);
    if (hit && rule.rule === 'never') rejections.push(`Matches your custom rule ${name}, which is set to Never`);
    if (!hit && rule.rule === 'must') rejections.push(`Doesn't match your custom rule ${name}`);
    if (hit && (rule.rule === 'prefer' || rule.rule === 'must')) {
      custom++;
      match('customRules', `custom rule ${name}`);
    }
    if (hit && rule.rule === 'avoid') {
      custom--;
      misses.push(`Matches custom rule ${name}, which you'd rather avoid`);
    }
  }
  scores.customRules = custom;

  scores.size = UNKNOWN_SIZE;
  const budget = t.sizeMbPerHour;
  const size = knownSize(c);
  if (size !== undefined) {
    const mb = size / 1e6;
    const hours = runtimeFor(r, ctx) / 60;
    const perHour = mb / hours;
    if (budget?.max !== undefined && perHour > budget.max) {
      rejections.push(`Larger than your size budget (${formatMb(mb)}, budget ${formatMb(budget.max * hours)})`);
    } else if (budget?.min !== undefined && ctx.runtimeMinutes && perHour < budget.min) { // a guessed runtime only ever caps, never floors
      rejections.push(`Smaller than your size budget (${formatMb(mb)}, at least ${formatMb(budget.min * hours)})`);
    } else if (budget?.max !== undefined || budget?.min !== undefined) {
      match('size', 'within size budget');
    }
    scores.size = budget?.prefer === 'smaller' ? -Math.round(perHour) : budget?.prefer === 'larger' ? Math.round(perHour) : 0;
  }
  const around = sizeAround(t, r, ctx);
  if (size !== undefined && around) {
    const each = size / 1e6 / around.count;
    // Closest wins: the size key is how far off it is. Within a quarter either way counts as a match.
    scores.size = -Math.round(Math.abs(each - around.mb));
    if (Math.abs(each - around.mb) <= around.mb * 0.25) match('size', `about the size you prefer (${formatMb(each)}${around.unit})`);
    else misses.push(`${each > around.mb ? 'Larger' : 'Smaller'} than the size you prefer (${formatMb(each)}${around.unit}, you prefer about ${formatMb(around.mb)})`);
  }

  // Matches are listed in the user's priority order so verdicts lead with what matters most.
  const rest = (Object.keys(found) as CriterionKey[]).filter((k) => !order.includes(k));
  const matches = [...order, ...rest].flatMap((k) => found[k] ?? []);
  const sortKey = [...order.map((k) => scores[k] ?? 1), ctx.propers === 'doNotPrefer' ? 0 : (r.proper ? 1 : 0) + (r.repack ? 1 : 0)];
  return { rejections, matches, misses, sortKey, facts };
}

/** Indexers report a missing size as 0 or nothing: both mean unknown. */
function knownSize(c: Pick<Candidate, 'sizeBytes'>): number | undefined {
  return c.sizeBytes !== undefined && Number.isFinite(c.sizeBytes) && c.sizeBytes > 0 ? c.sizeBytes : undefined;
}

/** Minutes the size budget is measured against. */
function runtimeFor(r: Release, ctx: Context): number {
  // ponytail: unknown runtime falls back to a generous typical length so the budget still caps; real runtime wins when known.
  return ctx.runtimeMinutes || (isTv(r) ? 60 * Math.max(1, ctx.episodes ?? 1) : 150);
}

/**
 * The most this release may weigh in MB: the install-wide maximum or the target's size budget, whichever is smaller.
 * Undefined when neither is set. Lets a grab check the real size (from the .torrent, NZB or client) by the same rules.
 */
export function sizeCapMb(release: Release, target: QualityTarget, ctx: Context = {}): number | undefined {
  const caps: number[] = [];
  if (ctx.limits?.maximumSizeMb) caps.push(ctx.limits.maximumSizeMb);
  const max = target.sizeMbPerHour?.max;
  if (max !== undefined) caps.push((max * runtimeFor(release, ctx)) / 60);
  return caps.length ? Math.min(...caps) : undefined;
}

function isTv(r: Release): boolean {
  return r.season !== undefined || Boolean(r.seasonPack) || Boolean(r.airDate) || Boolean(r.episodes?.length) || Boolean(r.absoluteEpisodes?.length);
}

/** The preferred size that applies to this release: per episode for TV (packs divided by their episodes), else per movie. */
function sizeAround(t: QualityTarget, r: Release, ctx: Context) {
  const tv = isTv(r);
  const mb = tv ? t.sizeAround?.episodeMb : t.sizeAround?.movieMb;
  if (!mb) return undefined;
  // ponytail: a pack's episode count comes from what it's judged for; a pack found by an episode search counts as 1.
  const count = !tv ? 1 : r.seasonPack ? Math.max(1, ctx.episodes ?? 1) : Math.max(1, r.episodes?.length ?? r.absoluteEpisodes?.length ?? 1);
  return { mb, count, unit: tv ? ' an episode' : '' };
}

function compareKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function upgradeBlocker(current: CurrentFile, cand: Candidate, candKey: number[], t: QualityTarget, ctx: Context): string | undefined {
  const cur = assess({ release: current.release, title: current.title, sizeBytes: current.sizeBytes }, t, ctx, current.musicFormat);
  const c = cand.release;
  const f = current.release;
  const sameQuality = c.resolution === f.resolution && c.source === f.source;
  const propers = ctx.propers ?? 'preferAndUpgrade';
  // A proper/repack replaces the same quality outright, but only when it isn't otherwise worse (HDR, audio, group): the last key is the proper bonus.
  if (propers === 'preferAndUpgrade' && sameQuality && (c.proper || c.repack) && !(f.proper || f.repack) && compareKeys(candKey.slice(0, -1), cur.sortKey.slice(0, -1)) >= 0) return undefined;
  const stop = t.upgrade?.stopAfterDays;
  if (stop === 0) return 'Upgrades are off for this target';
  if (stop !== undefined && current.firstImportedDaysAgo !== undefined && current.firstImportedDaysAgo >= stop) {
    return `Upgrades stopped ${stop} days after the first download`;
  }
  if (meetsUntil(cur.facts, f.releaseGroup, t)) return 'The file you have already meets your upgrade goal';
  // The last key is the proper/repack bonus: with doNotUpgrade it ranks releases but never justifies a replacement.
  const [a, b] = propers === 'doNotUpgrade' ? [candKey.slice(0, -1), cur.sortKey.slice(0, -1)] : [candKey, cur.sortKey];
  if (compareKeys(a, b) <= 0) return 'Not better than the file you already have';
  return undefined;
}

function finish(a: Assessment): Evaluation {
  const accepted = a.rejections.length === 0;
  const verdict = accepted
    ? `Accepted: ${a.matches.slice(0, 3).join(', ') || 'meets your target'}`
    : `Rejected: ${lowerFirst(a.rejections[0]!)}`;
  return { accepted, rejections: a.rejections, matches: a.matches, misses: a.misses, verdict, sortKey: a.sortKey };
}

export function evaluate(candidate: Candidate, target: QualityTarget, ctx: Context = {}): Evaluation {
  const { current, ...rest } = ctx;
  const a = assess(candidate, target, rest);
  if (current) {
    const why = upgradeBlocker(current, candidate, a.sortKey, target, rest);
    if (why) a.rejections.push(why);
  }
  const d = target.delay;
  const age = candidate.ageMinutes;
  const l = ctx.limits ?? {};
  const usenet = candidate.protocol === 'usenet';
  if (usenet && l.minimumAgeMinutes && age !== undefined && age < l.minimumAgeMinutes) {
    a.rejections.push(`Too new to download from Usenet yet (posted ${formatMinutes(age)} ago, minimum ${formatMinutes(l.minimumAgeMinutes)})`);
  }
  if (usenet && l.retentionDays && age !== undefined && age > l.retentionDays * 1440) a.rejections.push(`Older than your Usenet retention (${l.retentionDays} days)`);
  const size = knownSize(candidate);
  if (l.maximumSizeMb && size === undefined) {
    a.rejections.push(`Size unknown, so it can't be checked against your maximum size (${formatMb(l.maximumSizeMb)})`);
  } else if (l.maximumSizeMb && size! / 1e6 > l.maximumSizeMb) {
    a.rejections.push(`Larger than your maximum size (${formatMb(size! / 1e6)}, maximum ${formatMb(l.maximumSizeMb)})`);
  }
  // A number applies to every indexer; a map holds each indexer's own minimum, by name.
  const minSeeders = typeof l.minimumSeeders === 'number' ? l.minimumSeeders : candidate.indexer ? l.minimumSeeders?.[candidate.indexer] : undefined;
  if (!usenet && minSeeders && candidate.seeders !== undefined && candidate.seeders < minSeeders) {
    a.rejections.push(`Too few seeders (${candidate.seeders}, minimum ${minSeeders})`);
  }
  const delayAge = age ?? (candidate.protocol === 'soulseek' ? 0 : undefined);
  if (d && delayAge !== undefined && delayAge < d.minutes && (!d.protocol || d.protocol === candidate.protocol)
    && !meetsUntil(a.facts, candidate.release.releaseGroup, target)) {
    a.rejections.push(`Waiting up to ${formatMinutes(d.minutes)} for a better release (this one appeared ${formatMinutes(delayAge)} ago)`);
  }
  return finish(a);
}

/**
 * Is MUSE still looking for something better than this file? No once upgrades are off or stopped, or the file meets the
 * upgrade goal. A target without a goal keeps upgrading to anything that ranks higher.
 */
export function upgradesWanted(current: CurrentFile, target: QualityTarget, ctx: Context = {}): boolean {
  const stop = target.upgrade?.stopAfterDays;
  if (stop === 0) return false;
  if (stop !== undefined && current.firstImportedDaysAgo !== undefined && current.firstImportedDaysAgo >= stop) return false;
  return !meetsUntil(factsOf(current.release, current.title, ctx, current.musicFormat), current.release.releaseGroup, target);
}

/** Would `candidate` replace `current`? Ignores the delay; honours the upgrade policy. */
export function isUpgrade(current: CurrentFile, candidate: Candidate, target: QualityTarget, ctx: Context = {}): boolean {
  const { current: _ignored, ...rest } = ctx;
  const a = assess(candidate, target, rest);
  return a.rejections.length === 0 && !upgradeBlocker(current, candidate, a.sortKey, target, rest);
}

export type Ranked = Evaluation & { candidate: Candidate };

/** Best first: accepted, then criteria order, then proper/repack, then seeders, then newest. */
export function rank(candidates: Candidate[], target: QualityTarget, ctx: Context = {}): Ranked[] {
  const list: Ranked[] = candidates.map((candidate) => ({ candidate, ...evaluate(candidate, target, ctx) }));
  const age = (r: Ranked) => r.candidate.ageMinutes ?? 1e12;
  list.sort((a, b) => Number(b.accepted) - Number(a.accepted) || compareKeys(b.sortKey, a.sortKey)
    || (b.candidate.seeders ?? 0) - (a.candidate.seeders ?? 0) || age(a) - age(b));

  const winner = list[0];
  if (!winner?.accepted) return list;
  winner.verdict = winner.verdict.replace(/^Accepted/, 'Chosen');
  const order = target.criteriaOrder.length ? target.criteriaOrder : DEFAULT_ORDER;
  for (const r of list.slice(1)) {
    if (!r.accepted) continue;
    const i = r.sortKey.findIndex((v, n) => v !== winner.sortKey[n]);
    const why = i < 0 ? 'has more seeders or is newer' : i < order.length ? `is better on ${NOUNS[order[i]!]}` : 'is a proper or repack';
    r.verdict = `Passed over: the chosen release ${why}`;
  }
  return list;
}

function untilText(u: UpgradeUntil): string {
  const parts = [u.resolution, u.source && label(u.source), u.hdr && label(u.hdr), u.audio && label(u.audio)].filter(Boolean);
  const s = parts.join(' ');
  return u.trustedGroup ? (s ? `${s} from a trusted group` : 'a trusted group') : s;
}

/** Plain-language answer to "what would replace this file?". */
export function whatWouldBeatThis(current: CurrentFile, target: QualityTarget, ctx: Context = {}): string {
  const r = current.release;
  const facts = factsOf(r, current.title, ctx, current.musicFormat);
  const until = target.upgrade?.until;
  const stop = target.upgrade?.stopAfterDays;
  if (meetsUntil(facts, r.releaseGroup, target)) {
    return `Meets your upgrade goal (${untilText(until!)}). Only a proper or repack of the same quality would replace it.`;
  }
  if (stop === 0) return 'Upgrades are off for this target; only a proper or repack of the same quality would replace it.';

  const wants: string[] = [];
  for (const k of target.criteriaOrder.length ? target.criteriaOrder : DEFAULT_ORDER) {
    if (isRuleCriterion(k)) {
      const j = judge(facts[k], rulesFor(target, k));
      const best = j.positives[0];
      if (best && j.hit !== best) wants.push(`${label(best)} (this ${describe(facts[k])})`);
      else if (j.avoided[0]) wants.push(`no ${label(j.avoided[0])}`);
    } else if (k === 'releaseGroup' && target.groups?.trusted?.length && !isTrusted(r.releaseGroup, target)) {
      wants.push('a trusted group');
    } else if (k === 'customRules') {
      for (const rule of target.customRules ?? []) {
        const re = compilePattern(rule.pattern);
        if (rule.rule === 'prefer' && re && !re.test(current.title)) wants.push(`a match for "${rule.label ?? rule.pattern}"`);
      }
    }
  }
  if (!wants.length) return 'Already the best this target allows; only a proper or repack of the same quality would replace it.';
  const limits = [until && untilText(until) && `once a file reaches ${untilText(until)}`, stop !== undefined && `${stop} days after the first download`]
    .filter(Boolean).join(' or ');
  return `What would replace it, most important first: ${wants.slice(0, 3).join(', ')}.${limits ? ` Upgrades stop ${limits}.` : ''}`;
}

export type TargetTest = {
  total: number;
  accepted: number;
  rejected: number;
  chosen?: string;
  /** Most common reasons for rejection, specifics in brackets stripped. */
  commonRejections: { reason: string; count: number }[];
  results: { title: string; accepted: boolean; verdict: string }[];
};

/** Replays a target against releases for the "Test this target" panel. */
export function testTarget(target: QualityTarget, candidates: Candidate[], ctx: Context = {}): TargetTest {
  const ranked = rank(candidates, target, ctx);
  const counts = new Map<string, number>();
  for (const r of ranked) {
    for (const reason of new Set(r.rejections.map((x) => x.replace(/\s*\(.*\)$/, '')))) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const accepted = ranked.filter((r) => r.accepted).length;
  return {
    total: ranked.length,
    accepted,
    rejected: ranked.length - accepted,
    chosen: ranked[0]?.accepted ? ranked[0].candidate.title : undefined,
    commonRejections: [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    results: ranked.map((r) => ({ title: r.candidate.title, accepted: r.accepted, verdict: r.verdict })),
  };
}
