// Release / file name parser. Clean-room: written from public naming conventions,
// not derived from any *arr code. Output is structured facts that Quality Targets
// match against, so users never write regex.

export type Resolution = '480p' | '576p' | '720p' | '1080p' | '2160p';
export type Source = 'remux' | 'bluray' | 'webdl' | 'webrip' | 'web' | 'hdtv' | 'dvd' | 'telesync' | 'cam';
export type VideoCodec = 'h265' | 'h264' | 'av1' | 'xvid' | 'vc1' | 'mpeg2';
export type Hdr = 'dv' | 'hdr10plus' | 'hdr10' | 'hdr' | 'hlg';
export type AudioCodec = 'truehd' | 'dts-hd-ma' | 'dts-x' | 'dts-hd' | 'dts' | 'ddp' | 'dd' | 'aac' | 'flac' | 'opus' | 'pcm' | 'mp3';

export type Release = {
  title: string;
  year?: number;
  season?: number;
  seasons?: number[];
  episodes?: number[];
  absoluteEpisodes?: number[];
  airDate?: string;
  seasonPack: boolean;
  resolution?: Resolution;
  source?: Source;
  videoCodec?: VideoCodec;
  hdr: Hdr[];
  /** True when the release is Dolby Vision Profile 5 / DV-only without HDR10/HDR10+/HDR/P7/P8 fallback. */
  dvProfile5?: boolean;
  audioCodecs: AudioCodec[];
  audioChannels?: string;
  atmos: boolean;
  streamingService?: string;
  edition?: string;
  releaseGroup?: string;
  proper: boolean;
  repack: boolean;
  languages: string[];
  threeD: boolean;
  hardcodedSubs: boolean;
};

const B = '(?<![a-z0-9])'; // token start
const E = '(?![a-z0-9])'; // token end
const tag = (src: string, flags = 'i') => new RegExp(`${B}(?:${src})${E}`, flags);

const RESOLUTION = tag('(2160|1080|720|576|480)[pi]|4k|uhd');
const SE = new RegExp(`${B}S((?:19|20)\\d{2}|\\d{1,2})((?:[ ._-]?E\\d{1,4})+)(?:[a-d])?(?:-(\\d{1,4}))?${E}`, 'i');
const NXN = new RegExp(`${B}(\\d{1,2})x(\\d{1,3})(?:-(\\d{1,3}))?${E}`, 'i');
const SEASON_EPISODE = new RegExp(`${B}(?:season[ ._-]*|s)((?:19|20)\\d{2}|\\d{1,2})(?:[ ._-]|\\s*-\\s*)+(?:episode|ep\\.?)[ ._-]*(\\d{1,4})(?:-(\\d{1,4}))?${E}`, 'i');
const EPISODE_WORD = new RegExp(`${B}(?:episode|ep\\.?)[ ._-]*(\\d{1,4})(?:-(\\d{1,4}))?${E}`, 'i');
const SEASON_PACK = new RegExp(`${B}S((?:19|20)\\d{2}|\\d{1,2})(?:-S?(\\d{1,2}))?${E}|${B}season[ ._]?((?:19|20)\\d{2}|\\d{1,2})(?:-(\\d{1,2}))?${E}`, 'i');
const AIR_DATE = /(?<!\d)((?:19|20)\d{2})[._ -](\d{2})[._ -](\d{2})(?!\d)/;
const YEAR = new RegExp(`${B}((?:19|20)\\d{2})${E}`, 'gi');
const ANIME_EPISODE = /\s-\s(\d{1,4})(?:v\d)?(?=\s|$|\[|\()/;

// First match in list order wins.
const SOURCES: [Source, RegExp][] = [
  ['remux', tag('remux')],
  ['bluray', tag('blu-?ray|bd-?rip|br-?rip|bd25|bd50')],
  ['webdl', tag('web-?dl')],
  ['webrip', tag('web-?rip|hd-?rip')],
  ['web', tag('web')],
  ['hdtv', tag('hdtv|pdtv|sdtv|tvrip')],
  ['dvd', tag('dvd-?rip|dvdr|dvd5|dvd9|dvd')],
  ['telesync', tag('hd-?ts|telesync|tele-?sync')],
  ['cam', tag('hd-?cam|cam-?rip|cam')],
];
const CODECS: [VideoCodec, RegExp][] = [
  ['h265', tag('[xh]\\.?265|hevc')],
  ['h264', tag('[xh]\\.?264|avc')],
  ['av1', tag('av1')],
  ['xvid', tag('xvid|divx')],
  ['vc1', tag('vc-?1')],
  ['mpeg2', tag('mpeg-?2')],
];
// All matches kept, in this order.
let HDRS: [Hdr, RegExp][] = [
  ['dv', tag('dv|dovi|dolby[ ._-]?vision')],
  ['hdr10plus', tag('hdr10\\+|hdr10plus')],
  ['hdr10', tag('hdr10(?!\\+|plus)')],
  ['hdr', tag('hdr')],
  ['hlg', tag('hlg')],
];
// Audio tags may be glued to a channel count (DDP5.1), so they only forbid a following letter.
const audio = (src: string) => new RegExp(`${B}(?:${src})(?![a-z])`, 'i');
const AUDIO: [AudioCodec, RegExp][] = [
  ['truehd', audio('true-?hd')],
  ['dts-hd-ma', audio('dts-?hd[ ._-]?ma')],
  ['dts-x', audio('dts[ ._-]?x(?!\\d)')], // not "DTS.x264"
  ['dts-hd', audio('dts-?hd(?![ ._-]?ma)')],
  ['dts', audio('dts(?![ ._-]?(?:hd|x(?!\\d)))')],
  ['ddp', audio('ddp|dd\\+|e-?ac-?3')],
  ['dd', new RegExp(`${B}(?:dd|(?<!e-?)ac-?3)(?![a-z+])`, 'i')], // not the tail of "E-AC-3"
  ['aac', audio('aac')],
  ['flac', audio('flac')],
  ['opus', audio('opus')],
  ['pcm', audio('l?pcm')],
  ['mp3', audio('mp3')],
];
const CHANNELS = /(?<!\d)(?<!\d\.)([1-9]\.[0-2])(?!\d)(?!\.\d)/;
// Codec names containing digits are blanked before looking for a channel count ("EAC3.2.0").
const CODEC_DIGITS = /e-?ac-?3|ac-?3|[xh]\.?26[45]|mpeg-?2|vc-?1|av1|mp3/gi;
// Case-sensitive: these short codes are only meaningful in upper case.
const SERVICES = ['AMZN', 'NF', 'DSNP', 'ATVP', 'HMAX', 'MAX', 'HULU', 'PCOK', 'PMTP', 'CRAV', 'STAN', 'CR', 'iT', 'ROKU', 'VUDU'];
const serviceRe = (list: string[]) => new RegExp(`(?<![A-Za-z0-9])(${list.map(escape).join('|')})(?![A-Za-z0-9])`);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let SERVICE = serviceRe(SERVICES);
const BASE_HDRS = HDRS;

/**
 * Curated attribute knowledge, shipped as versioned data through the feed so the parser learns new tags without an
 * app release. Group lists are suggestions for Quality targets; the parser itself doesn't use them.
 */
export type AttributePack = {
  version: number;
  streamingServices?: string[];
  hdrAliases?: Partial<Record<Hdr, string[]>>;
  groupLists?: Record<string, { trusted?: string[]; blocked?: string[] }>;
};
const SAFE_TAG = /^[A-Za-z0-9+][A-Za-z0-9+ .-]{0,23}$/;

/** Applies a pack on top of the built-in dictionaries (replacing any pack applied before). Unsafe entries are skipped. */
export function applyAttributePack(pack: AttributePack) {
  const services = (pack.streamingServices ?? []).filter((s) => SAFE_TAG.test(s));
  SERVICE = serviceRe([...SERVICES, ...services.filter((s) => !SERVICES.includes(s))]);
  const extra = Object.entries(pack.hdrAliases ?? {}).flatMap(([hdr, names]) =>
    BASE_HDRS.some(([h]) => h === hdr) ? (names ?? []).filter((n) => SAFE_TAG.test(n)).map((n): [Hdr, RegExp] => [hdr as Hdr, tag(escape(n))]) : []);
  // Keep the built-in order (most specific first); a pack alias joins its format's place in the list.
  HDRS = BASE_HDRS.flatMap((entry) => [entry, ...extra.filter(([h]) => h === entry[0])]);
}
const EDITIONS: [string, RegExp][] = [
  ["Director's Cut", tag("director'?s?[ ._-]cut")],
  ['Final Cut', tag('final[ ._-]cut')],
  ['Extended', tag('extended')],
  ['Unrated', tag('unrated')],
  ['Theatrical', tag('theatrical')],
  ['Remastered', tag('remastered')],
  ['IMAX', tag('imax')],
  ['Criterion', tag('criterion')],
  ['Special Edition', tag('special[ ._-]edition')],
];
const LANGUAGES: [string, RegExp][] = [
  ['multi', tag('multi')],
  ['dual', tag('dual(?:[ ._-]audio)?')],
  ['french', tag('french|truefrench|vff|vfq')],
  ['german', tag('german')],
  ['spanish', tag('spanish|castellano|latino')],
  ['italian', tag('italian|ita')],
  ['japanese', tag('japanese')],
  ['korean', tag('korean')],
  ['hindi', tag('hindi')],
];
const NOT_GROUPS = /^(?:dl|hd|ma|sbs|ou|rip|ray|x|web|dts|[xh]26[45]|hevc|avc)$/i;
const EXTENSION = /\.(?:mkv|mp4|m4v|avi|wmv|mov|webm|ts|iso)$/i;

const firstOf = <T>(list: [T, RegExp][], s: string) => list.find(([, re]) => re.test(s))?.[0];
const allOf = <T>(list: [T, RegExp][], s: string) => [...new Set(list.filter(([, re]) => re.test(s)).map(([v]) => v))];
const range = (a: number, b: number) => Array.from({ length: Math.max(b - a + 1, 1) }, (_, i) => a + i);

function episodeList(part: string): number[] {
  const out: number[] = [];
  for (const m of part.matchAll(/(-?)\s*E?(\d{1,4})/gi)) {
    const n = Number(m[2]);
    const prev = out.at(-1);
    if (m[1] && prev !== undefined && n > prev) out.push(...range(prev + 1, n));
    else out.push(n);
  }
  return out;
}

function cleanTitle(s: string): string {
  return s
    .replace(/[._]/g, ' ')
    .replace(/[[\](){}]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s-]+|[\s-]+$/g, '');
}

const DV_P5_EXPLICIT = /\b(?:p5|profile[ ._-]?5|dv5)\b/i;
const DV_COMPAT_FALLBACK = /\b(?:p7|p8|profile[ ._-]?[78]|hybrid)\b/i;

/** Detects Dolby Vision Profile 5 / DV-only releases lacking HDR10 fallback (purple/green tint risk on non-DV displays). */
export function isDolbyVisionProfile5(hdr: readonly Hdr[], rawTail: string): boolean {
  if (!hdr.includes('dv')) return false;
  if (DV_P5_EXPLICIT.test(rawTail)) return true;
  if (hdr.includes('hdr10') || hdr.includes('hdr10plus') || hdr.includes('hdr')) return false;
  if (DV_COMPAT_FALLBACK.test(rawTail)) return false;
  return true;
}

export function parse(input: string): Release {
  let name = input.trim().replace(EXTENSION, '');
  const r: Release = {
    title: '', seasonPack: false, hdr: [], audioCodecs: [], atmos: false,
    proper: false, repack: false, languages: [], threeD: false, hardcodedSubs: false,
  };

  // Anime style: "[Group] Title - 12 (1080p) [HASH]"
  const lead = name.match(/^\[([^\]]+)\]\s*/);
  if (lead) {
    r.releaseGroup = lead[1];
    name = name.slice(lead[0].length);
  } else {
    const group = name.replace(/(\s*\[[^\]]*\])+$/, '').match(/-([a-z0-9][a-z0-9_]*)$/i)?.[1];
    if (group && !NOT_GROUPS.test(group)) r.releaseGroup = group;
  }

  // Strong markers decide where the title ends.
  const marks: number[] = [];
  const anime = lead ? name.match(ANIME_EPISODE) : null;
  const se = name.match(SE);
  const nxn = se ? null : name.match(NXN);
  const seWord = se || nxn ? null : name.match(SEASON_EPISODE);
  const epWord = se || nxn || seWord ? null : name.match(EPISODE_WORD);
  const pack = se || nxn || seWord ? null : name.match(SEASON_PACK);
  const date = name.match(AIR_DATE);
  const res = name.match(RESOLUTION);
  for (const m of [anime, se, nxn, seWord, epWord, pack, date, res]) if (m?.index !== undefined) marks.push(m.index);
  if (!marks.length) {
    for (const [, re] of [...SOURCES, ...CODECS]) {
      const i = name.search(re);
      if (i >= 0) marks.push(i);
    }
  }
  let titleEnd = marks.length ? Math.min(...marks) : name.length;

  // Year: last realistic release year (1900..currentYear+2) in the title region that isn't the first word ("1917.2019...").
  // Leaves future/sci-fi years in titles like "Blade Runner 2049" or "Cyberpunk 2077" intact.
  const maxYear = new Date().getFullYear() + 2;
  const years = [...name.slice(0, titleEnd).matchAll(YEAR)].filter((m) => {
    const y = Number(m[1]);
    return m.index > 0 && y >= 1900 && y <= maxYear;
  });
  const year = years.at(-1);
  if (year) {
    r.year = Number(year[1]);
    titleEnd = year.index;
  }
  r.title = cleanTitle(name.slice(0, titleEnd));
  const tail = name.slice(titleEnd);

  if (anime) r.absoluteEpisodes = [Number(anime[1])];
  if (se) {
    r.season = Number(se[1]);
    r.episodes = episodeList(se[2] + (se[3] ? `-${se[3]}` : ''));
  } else if (nxn) {
    r.season = Number(nxn[1]);
    const first = Number(nxn[2]);
    r.episodes = nxn[3] && Number(nxn[3]) > first ? range(first, Number(nxn[3])) : [first];
  } else if (seWord) {
    r.season = Number(seWord[1]);
    const first = Number(seWord[2]);
    r.episodes = seWord[3] && Number(seWord[3]) > first ? range(first, Number(seWord[3])) : [first];
  } else if (pack) {
    r.seasonPack = true;
    const from = Number(pack[1] ?? pack[3]);
    const to = pack[2] ?? pack[4];
    if (to && Number(to) > from) r.seasons = range(from, Number(to));
    else r.season = from;
    // Fansub "Show S2 - 05": the bare season plus an episode is one episode of that season, not a season pack.
    if (anime && r.season !== undefined) {
      r.seasonPack = false;
      r.episodes = [Number(anime[1])];
      delete r.absoluteEpisodes;
    }
  }
  if (epWord && !r.episodes?.length && !r.absoluteEpisodes?.length) {
    const first = Number(epWord[1]);
    r.absoluteEpisodes = epWord[2] && Number(epWord[2]) > first ? range(first, Number(epWord[2])) : [first];
  }
  if (date) r.airDate = `${date[1]}-${date[2]}-${date[3]}`;

  const resTag = tail.match(RESOLUTION)?.[0].toLowerCase();
  if (resTag) r.resolution = resTag === '4k' || resTag === 'uhd' ? '2160p' : (`${resTag.slice(0, -1)}p` as Resolution);
  r.source = firstOf(SOURCES, tail);
  r.videoCodec = firstOf(CODECS, tail);
  r.hdr = allOf(HDRS, tail);
  r.dvProfile5 = isDolbyVisionProfile5(r.hdr, tail);
  r.audioCodecs = allOf(AUDIO, tail);
  r.audioChannels = tail.replace(CODEC_DIGITS, ' ').match(CHANNELS)?.[1];
  r.atmos = tag('atmos').test(tail);
  r.streamingService = tail.match(SERVICE)?.[1];
  r.edition = firstOf(EDITIONS, tail);
  r.proper = tag('proper').test(tail);
  r.repack = tag('repack\\d?|rerip').test(tail);
  r.languages = allOf(LANGUAGES, tail);
  r.threeD = tag('3d|h-?sbs|half-?sbs|h-?ou').test(tail);
  r.hardcodedSubs = tag('hc|hardsub|hardcoded').test(tail);

  for (const k of Object.keys(r) as (keyof Release)[]) if (r[k] === undefined) delete r[k];
  return r;
}
