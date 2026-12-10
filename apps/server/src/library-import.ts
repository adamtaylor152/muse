// High-accuracy from-scratch Library Import: discovers movies, TV shows, and music across messy real-world
// folder layouts (subfolders, nested grouping folders, loose movie files, .nfo files), identifies each item
// using a multi-signal matcher (embedded IDs, NFO IDs, multi-query TMDB/MusicBrainz search, roman numerals,
// trailing articles, country disambiguators, sequel guards, year tolerance, and popularity tie-breaking),
// streams live scan progress over SSE, and imports confirmed titles in bulk.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import type { Tmdb } from '@muse/metadata';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { enqueue, logActivity, publish, resolve as resolveAttention } from './jobs.ts';
import { upsertWork, type Alias } from './library.ts';
import { mapMusicFiles, musicBrainz, syncAlbums } from './music.ts';

export type ImportKind = 'movie' | 'series' | 'music';
export type MatchConfidence = 'exact' | 'high' | 'review' | 'unmatched' | 'manual';

export type MatchCandidate = {
  provider: 'tmdb' | 'musicbrainz';
  id: string;
  title: string;
  originalTitle?: string | null;
  year: number | null;
  posterPath?: string | null;
  overview?: string | null;
  rating?: number | null;
  countries?: string[];
  disambiguation?: string | null;
  score: number;
  aliases: Alias[];
};

export type DiscoveredItem = {
  id: string;
  path: string;
  relPath: string;
  name: string;
  kind: ImportKind;
  isLooseFile: boolean;
  fileCount: number;
  seasonCount: number;
  albumCount: number;
  totalBytes: number;
  quality: string | null;
  sampleFiles: string[];
  parsedTitle: string;
  parsedYear: number | null;
  parsedCountry: string | null;
  altTitles: string[];
  embeddedAliases: Alias[];
  nfoSource: boolean;
  nfoTitle?: string | null;
  nfoYear?: number | null;
  alreadyInLibrary: boolean;
  existingWorkId: string | null;
  existingTitle: string | null;
};

export type ScanItem = DiscoveredItem & {
  confidence: MatchConfidence;
  match: MatchCandidate | null;
  alternatives: MatchCandidate[];
  signals: string[];
  reason: string;
};

export type ScanCounts = {
  total: number;
  exact: number;
  high: number;
  review: number;
  unmatched: number;
  alreadyInLibrary: number;
};

export type ScanSession = {
  id: string;
  path: string;
  kind: ImportKind;
  phase: 'discovering' | 'matching' | 'ready' | 'importing' | 'done' | 'cancelled' | 'error';
  error?: string;
  startedAt: number;
  finishedAt?: number;
  processed: number;
  total: number;
  current: string;
  counts: ScanCounts;
  items: ScanItem[];
  importResult?: {
    imported: number;
    skipped: number;
    files: number;
    moved: number;
    failed: string[];
    rootFolderId: string | null;
  };
  cancelled: boolean;
};

export type ApplyItemInput = {
  path: string;
  isLooseFile?: boolean;
  match: {
    provider: 'tmdb' | 'musicbrainz';
    id: string;
    title: string;
    year?: number | null;
    posterPath?: string | null;
    overview?: string | null;
    aliases?: Alias[];
  };
  monitored?: boolean;
  targetId?: string | null;
};

export type ApplyLibraryInput = {
  sessionId?: string;
  rootPath: string;
  kind: ImportKind;
  addRootFolder?: boolean;
  organizeLooseFiles?: boolean;
  monitored?: boolean;
  targetId?: string | null;
  items: ApplyItemInput[];
};

export const VIDEO_RE = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov|mpg|mpeg|flv|vob|iso)$/i;
export const AUDIO_RE = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf|dff|aiff|wma)$/i;
export const SAMPLE_RE = /(^|[ ._-])(sample|trailer|preview)([ ._-]|$)/i;
const EXTRA_DIR_RE = /^(extras?|featurettes?|behind[\s._-]*the[\s._-]*scenes?|deleted[\s._-]*scenes?|interviews?|scenes?|shorts?|trailers?|other|subs?|subtitles?|sample|artwork|extrafanart|extrathumbs|bdmv|certificate|video_ts|audio_ts)$/i;
const SEASON_DIR_RE = /^(season[\s._-]*\d+|s\d{1,2}|specials?|ova|extras?)$/i;
const EPISODE_FILE_RE = /(?<![a-z0-9])(s\d{1,2}[ ._-]?e\d{1,4}|\d{1,2}x\d{2,3})(?![a-z0-9])|\s-\s\d{1,4}(?:v\d)?(?=\s|$|\[|\()/i;
const NFO_MAX_BYTES = 65_536;

// ---------- ID extraction (folder names, file names, .nfo files) ----------

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/** Extracts TMDB, TVDB, IMDb, and MusicBrainz IDs embedded in folder or file names. */
export function extractEmbeddedIds(name: string, kind: ImportKind): Alias[] {
  const out: Alias[] = [];
  const seen = new Set<string>();
  const add = (provider: string, namespace: string, value: string) => {
    const k = `${provider}:${namespace}:${value.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ provider, namespace, value });
  };

  if (kind === 'music') {
    const mb = name.match(new RegExp(`[{\\[\\(](?:mb|mbid|musicbrainz)[-_:=]?(${UUID_RE})[}\\]\\)]`, 'i'));
    if (mb) add('musicbrainz', 'artist', mb[1]!.toLowerCase());
    return out;
  }

  const ns = kind === 'movie' ? 'movie' : 'series';
  const tmdbNs = kind === 'movie' ? 'movie' : 'tv';
  const tmdb = name.match(/[{\[\(]tmdb(?:id)?[-_:=](\d+)[}\]\)]/i);
  const tvdb = name.match(/[{\[\(]tvdb(?:id)?[-_:=](\d+)[}\]\)]/i);
  const imdb = name.match(/[{\[\(](?:imdb(?:id)?[-_:=])?(tt\d{6,10})[}\]\)]/i) ?? name.match(/(?<![a-z0-9])(tt\d{7,10})(?![a-z0-9])/i);
  if (tmdb) add('tmdb', tmdbNs, tmdb[1]!);
  if (tvdb) add('tvdb', ns, tvdb[1]!);
  if (imdb) add('imdb', ns, imdb[1]!.toLowerCase());
  return out;
}

export type NfoFacts = { aliases: Alias[]; title?: string; originalTitle?: string; year?: number };

/** Extracts external IDs and title/year from Kodi / Plex / Jellyfin / TinyMediaManager .nfo files. */
export function parseNfoContent(content: string, kind: ImportKind): NfoFacts {
  const aliases: Alias[] = [];
  const seen = new Set<string>();
  const add = (provider: string, namespace: string, value: string) => {
    const clean = value.trim();
    if (!clean) return;
    const k = `${provider}:${namespace}:${clean.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    aliases.push({ provider, namespace, value: provider === 'imdb' || provider === 'musicbrainz' ? clean.toLowerCase() : clean });
  };

  if (kind === 'music') {
    const mbid = content.match(new RegExp(`<musicbrainzartistid>\\s*(${UUID_RE})\\s*</musicbrainzartistid>`, 'i'))
      ?? content.match(new RegExp(`musicbrainz\\.org/artist/(${UUID_RE})`, 'i'));
    if (mbid) add('musicbrainz', 'artist', mbid[1]!);
    const title = content.match(/<name>\s*([^<]{1,200})\s*<\/name>/i)?.[1]?.trim();
    return { aliases, ...(title ? { title: decodeXml(title) } : {}) };
  }

  const ns = kind === 'movie' ? 'movie' : 'series';
  const tmdbNs = kind === 'movie' ? 'movie' : 'tv';

  for (const m of content.matchAll(/<uniqueid\b[^>]*type=["']([^"']+)["'][^>]*>\s*([^<]+?)\s*<\/uniqueid>/gi)) {
    const type = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (type === 'tmdb' && /^\d+$/.test(val)) add('tmdb', tmdbNs, val);
    else if (type === 'tvdb' && /^\d+$/.test(val)) add('tvdb', ns, val);
    else if (type === 'imdb' && /^tt\d{6,10}$/i.test(val)) add('imdb', ns, val);
  }
  const tmdbTag = content.match(/<tmdbid>\s*(\d+)\s*<\/tmdbid>/i)
    ?? content.match(/themoviedb\.org\/(?:movie|tv)\/(\d+)/i);
  if (tmdbTag) add('tmdb', tmdbNs, tmdbTag[1]!);

  const tvdbTag = content.match(/<tvdbid>\s*(\d+)\s*<\/tvdbid>/i)
    ?? content.match(/thetvdb\.com\/[^"'\s<>]*?(?:[?&]id=|series\/)(\d+)/i);
  if (tvdbTag) add('tvdb', ns, tvdbTag[1]!);

  const imdbTag = content.match(/<(?:imdbid|imdb)>\s*(tt\d{6,10})\s*<\/(?:imdbid|imdb)>/i)
    ?? content.match(/<id>\s*(tt\d{6,10})\s*<\/id>/i)
    ?? content.match(/imdb\.com\/title\/(tt\d{6,10})/i);
  if (imdbTag) add('imdb', ns, imdbTag[1]!);

  // Bare <id>12345</id> in tvshow.nfo is historically TVDB (Kodi convention) when numeric.
  if (kind === 'series' && !aliases.some((a) => a.provider === 'tvdb')) {
    const bareId = content.match(/<id>\s*(\d{4,8})\s*<\/id>/i);
    if (bareId) add('tvdb', 'series', bareId[1]!);
  }

  const title = content.match(/<title>\s*([^<]{1,200})\s*<\/title>/i)?.[1]?.trim();
  const originalTitle = content.match(/<originaltitle>\s*([^<]{1,200})\s*<\/originaltitle>/i)?.[1]?.trim();
  const yearStr = content.match(/<year>\s*((?:19|20)\d{2})\s*<\/year>/i)?.[1]
    ?? content.match(/<(?:premiered|releasedate)>\s*((?:19|20)\d{2})/i)?.[1];
  return {
    aliases,
    ...(title ? { title: decodeXml(title) } : {}),
    ...(originalTitle ? { originalTitle: decodeXml(originalTitle) } : {}),
    ...(yearStr ? { year: Number(yearStr) } : {}),
  };
}

const decodeXml = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'");

async function readFolderNfo(dir: string, kind: ImportKind, sampleFile?: string): Promise<NfoFacts> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nfos = entries.filter((e) => e.isFile() && /\.nfo$/i.test(e.name)).map((e) => e.name);
  if (!nfos.length) return { aliases: [] };
  const preferred = kind === 'series' ? ['tvshow.nfo'] : kind === 'music' ? ['artist.nfo'] : ['movie.nfo'];
  if (sampleFile) preferred.unshift(`${basename(sampleFile, extname(sampleFile))}.nfo`);
  nfos.sort((a, b) => {
    const ia = preferred.findIndex((p) => p.toLowerCase() === a.toLowerCase());
    const ib = preferred.findIndex((p) => p.toLowerCase() === b.toLowerCase());
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  for (const name of nfos.slice(0, 2)) {
    const full = join(dir, name);
    const s = await stat(full).catch(() => undefined);
    if (!s || s.size > NFO_MAX_BYTES) continue;
    const text = await readFile(full, 'utf8').catch(() => '');
    const parsed = parseNfoContent(text, kind);
    if (parsed.aliases.length || parsed.title) return parsed;
  }
  return { aliases: [] };
}

// ---------- Title cleaning, normalization & multi-signal scoring ----------

const COUNTRY_TAGS: Record<string, string> = {
  us: 'US', usa: 'US', uk: 'GB', gb: 'GB', au: 'AU', aus: 'AU', ca: 'CA', can: 'CA',
  nz: 'NZ', jp: 'JP', jpn: 'JP', kr: 'KR', kor: 'KR', de: 'DE', fr: 'FR', es: 'ES',
  it: 'IT', se: 'SE', no: 'NO', dk: 'DK', nl: 'NL', ie: 'IE', in: 'IN',
};

const ROMAN_MAP: Record<string, string> = {
  ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10', xi: '11', xii: '12',
};

const WORD_NUM: Record<string, string> = {
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
};

const EDITION_NOISE = /\b(?:extended(?:\s+cut|\s+edition)?|director'?s?\s+cut|final\s+cut|theatrical(?:\s+cut|\s+edition)?|unrated|remastered|imax|criterion|special\s+edition|ultimate\s+edition|collector'?s?\s+edition|anniversary\s+edition|open\s+matte|uncut|complete(?:\s+series|\s+collection)?|multi|dual[\s._-]*audio|proper|repack|internal)\b/gi;
const TECH_NOISE = /\b(?:2160p|1080p|720p|576p|480p|4k|uhd|hdr10\+?|hdr|dv|dovi|dolby[\s._-]*vision|remux|blu-?ray|bdrip|brrip|web-?dl|webrip|hdtv|dvdrip|x265|x264|h\.?265|h\.?264|hevc|avc|av1|10bit|8bit|truehd|atmos|dts-?hd(?:\s*ma)?|dts-?x|dts|ddp?\d\.\d|ac3|aac|flac|yts(?:\.[a-z]+)?|yify|rarbg|psa|qxr|tigole|amzn|nf|dsnp|atvp|hmax)\b/gi;

/** Moves trailing articles ("Godfather, The" → "The Godfather") back to the front. */
export function fixTrailingArticle(s: string): string {
  const m = s.match(/^(.+?),\s*(the|a|an)$/i);
  return m ? `${m[2]} ${m[1]}` : s;
}

export type ExtractedMeta = {
  title: string;
  year: number | null;
  country: string | null;
  altTitles: string[];
};

/**
 * Extracts a clean searchable title, release year, country disambiguator, and alternate titles
 * from a messy folder name and optional primary media filename.
 */
export function extractFolderMeta(rawName: string, kind: ImportKind, sampleFile?: string): ExtractedMeta {
  if (kind === 'music') {
    const clean = fixTrailingArticle(rawName.replace(/[{[][^}\]]*[}\]]/g, '').replace(/\s+/g, ' ').trim());
    return { title: clean || rawName, year: null, country: null, altTitles: [] };
  }

  let country: string | null = null;
  const altTitles: string[] = [];

  // Strip embedded ID tags first, e.g. {tmdb-123}, [imdbid-tt1234567].
  let work = rawName.replace(/[{\[](?:tmdb|tvdb|imdb|mb|mbid|musicbrainz)(?:id)?[-_:=][^}\]]+[}\]]/gi, ' ').trim();
  // Strip leading release group tags like "[YTS.MX] Inception (2010)" or "[SubsPlease] Show".
  work = work.replace(/^\[[^\]]+\]\s*/, '');

  // Capture explicit country disambiguator like "The Office (US)" or "Shameless (UK)".
  work = work.replace(/\(([A-Za-z]{2,3})\)/g, (full, code: string) => {
    const mapped = COUNTRY_TAGS[code.toLowerCase()];
    if (mapped) {
      country = country ?? mapped;
      return ' ';
    }
    return full;
  });

  // Extract year from explicit trailing/parenthesized "(2019)" or "[2019]" BEFORE general parsing,
  // so titles that start with or contain a 4-digit number ("1917 (2019)", "Blade Runner 2049 (2017)") stay intact!
  let year: number | null = null;
  const parenYears = [...work.matchAll(/[(\[]\s*((?:19|20)\d{2})\s*[)\]]/g)];
  if (parenYears.length) {
    const last = parenYears.at(-1)!;
    const candidateYear = Number(last[1]);
    if (candidateYear >= 1900 && candidateYear <= new Date().getFullYear() + 2) {
      year = candidateYear;
      work = (work.slice(0, last.index) + ' ' + work.slice(last.index + last[0].length)).trim();
    }
  }

  // Capture parenthetical alternate/foreign title like "Parasite (Gisaengchung)" or "Spirited Away (Sen to Chihiro)".
  work = work.replace(/\(([^()]{2,80})\)/g, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (!/^\d{4}$/.test(trimmed) && !TECH_NOISE.test(trimmed) && !EDITION_NOISE.test(trimmed)) {
      altTitles.push(fixTrailingArticle(trimmed));
    }
    TECH_NOISE.lastIndex = 0;
    EDITION_NOISE.lastIndex = 0;
    return ' ';
  });

  // Drop square-bracket metadata tags like [1080p] [x265] [BluRay].
  work = work.replace(/\[[^\]]*\]/g, ' ');

  // Use @muse/parser if the name looks like a scene/release name (dots/underscores or tech tags) or still has an unparenthesized year.
  const looksLikeRelease = /\.\d{4}\.|_\d{4}_|\b(?:2160p|1080p|720p|480p|bluray|web-?dl|webrip|remux|hdtv|x264|x265|hevc|s\d{2}e\d{2})\b/i.test(work);
  if (looksLikeRelease || year === null) {
    const parsed = parse(work);
    if (year === null && parsed.year && parsed.title.length >= 2) {
      year = parsed.year;
      work = parsed.title;
    } else if (looksLikeRelease && parsed.title.length >= 2) {
      work = parsed.title;
    }
  }

  // Clean separators and leftover edition/tech noise.
  let clean = work
    .replace(EDITION_NOISE, ' ')
    .replace(TECH_NOISE, ' ')
    .replace(/[._]/g, ' ')
    .replace(/\s*[-–—]\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  // If stripping left nothing (e.g. a film literally called "Extended" or "2012"), fall back to pre-stripped title.
  if (!clean) clean = rawName.replace(/[{\[][^}\]]*[}\]]/g, '').replace(/\((?:19|20)\d{2}\)/g, '').replace(/[._]/g, ' ').trim();

  clean = fixTrailingArticle(clean);

  // Dual title split on " / " or " AKA " (e.g. "La Casa de Papel / Money Heist").
  const aka = clean.split(/\s+(?:\/|aka)\s+/i).map((s) => s.trim()).filter(Boolean);
  if (aka.length > 1) {
    clean = fixTrailingArticle(aka[0]!);
    for (const extra of aka.slice(1)) altTitles.push(fixTrailingArticle(extra));
  }

  // Cross-check the primary media filename: great rescue when a folder is abbreviated ("LOTR 1", "hp1")
  // while the file inside has the full scene title ("The.Lord.of.the.Rings...2001.1080p.mkv").
  if (sampleFile) {
    const fileParsed = parse(basename(sampleFile, extname(sampleFile)));
    const fileTitle = fixTrailingArticle(fileParsed.title.replace(EDITION_NOISE, ' ').replace(/\s+/g, ' ').trim());
    if (fileTitle.length >= 3 && !/^(movie|video|film|disc\s*\d|cd\s*\d|part\s*\d|s\d+e\d+)$/i.test(fileTitle)) {
      if (canonicalize(fileTitle) !== canonicalize(clean)) altTitles.push(fileTitle);
      if (year === null && fileParsed.year) year = fileParsed.year;
    }
  }

  const dedupedAlts = [...new Set(altTitles.filter((t) => t.length >= 2 && canonicalize(t) !== canonicalize(clean)))];
  return { title: clean, year, country, altTitles: dedupedAlts };
}

/** Canonical form for robust comparison: strips diacritics, normalizes &, roman numerals, and spelled sequel numbers. */
export function canonicalize(s: string): string {
  const base = s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[&+]/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const tokens = base.split(/\s+/).filter(Boolean).map((tok, idx, arr) => {
    // Convert roman numerals when not the first word (avoids turning "I, Robot" into "1 Robot" or "V for Vendetta" into "5")
    if (idx > 0 && ROMAN_MAP[tok]) return ROMAN_MAP[tok]!;
    // Convert "part two" / "chapter three" / "episode four" → "part 2" etc.
    if (idx > 0 && /^(part|pt|chapter|vol|volume|episode|ep|book|act)$/.test(arr[idx - 1]!) && WORD_NUM[tok]) return WORD_NUM[tok]!;
    return tok;
  });
  return tokens.join(' ');
}

const stripArticle = (canon: string) => canon.replace(/^(?:the|a|an)\s+/, '');
const compact = (canon: string) => canon.replace(/\s+/g, '');

/** Extracts sequel/part numbers (ignoring 4-digit years and leading title numbers like "1917" or "28 Days Later"). */
function sequelNumbers(canon: string): string[] {
  const toks = canon.split(' ');
  const out: string[] = [];
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]!;
    if (/^\d{1,2}$/.test(t) && Number(t) >= 2 && Number(t) <= 20) {
      // Ignore things like "500 Days" or "21 Jump" (already skipped at i=0), keep trailing or after part/chapter/episode
      if (i === toks.length - 1 || /^(part|pt|chapter|vol|volume|episode|ep|season|book)$/.test(toks[i - 1]!)) {
        out.push(t);
      }
    }
  }
  return out;
}

function diceBigrams(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      m.set(bg, (m.get(bg) ?? 0) + 1);
    }
    return m;
  };
  const ma = bigrams(a);
  const mb = bigrams(b);
  let hits = 0;
  for (const [bg, ca] of ma) hits += Math.min(ca, mb.get(bg) ?? 0);
  return (2 * hits) / (a.length - 1 + (b.length - 1));
}

function levenshteinSim(a: string, b: string): number {
  if (a === b) return 1;
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  if (Math.abs(n - m) > Math.max(n, m) * 0.6) return 0;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  let curr = new Array<number>(m + 1);
  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return 1 - prev[m]! / Math.max(n, m);
}

/** Similarity in [0, 1] between two titles using canonical, compact, token, bigram, and edit-distance signals. */
export function titleSimilarity(rawA: string, rawB: string): number {
  const a = canonicalize(rawA);
  const b = canonicalize(rawB);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (compact(a) === compact(b)) return 0.98;
  const aa = stripArticle(a);
  const bb = stripArticle(b);
  if (aa === bb) return 0.97;
  if (compact(aa) === compact(bb)) return 0.95;

  // Check subtitle-stripped match (e.g. "Mission: Impossible - Fallout" vs "Mission: Impossible Fallout" already caught above;
  // this catches "Léon" vs "Léon: The Professional" or "The Lord of the Rings: Fellowship of the Ring" vs "Fellowship of the Ring").
  const ta = new Set(aa.split(' ').filter(Boolean));
  const tb = new Set(bb.split(' ').filter(Boolean));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const jaccard = inter / (ta.size + tb.size - inter);
  const containment = inter / Math.min(ta.size, tb.size);
  const dice = diceBigrams(aa, bb);
  const lev = levenshteinSim(aa, bb);

  let sim = jaccard * 0.42 + dice * 0.34 + lev * 0.24;
  // Boost when every word of the shorter title appears inside the longer one, scaled by length ratio.
  if (containment === 1 && Math.min(ta.size, tb.size) >= 2) {
    const ratio = Math.min(aa.length, bb.length) / Math.max(aa.length, bb.length);
    sim = Math.max(sim, 0.62 + ratio * 0.32);
  }
  return Math.min(1, sim);
}

export type TmdbSearchRow = {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  poster_path?: string | null;
  overview?: string;
  popularity?: number;
  vote_count?: number;
  vote_average?: number;
  origin_country?: string[];
};

export function scoreTmdbCandidate(
  query: { title: string; altTitles: string[]; year: number | null; country: string | null; nfoTitle?: string | null; nfoYear?: number | null },
  cand: TmdbSearchRow,
  kind: 'movie' | 'series',
): { score: number; titleSim: number; yearDelta: number | null; signals: string[] } {
  const candTitle = cand.title ?? cand.name ?? '';
  const candOrig = cand.original_title ?? cand.original_name ?? '';
  const candYearStr = (cand.release_date || cand.first_air_date || '').slice(0, 4);
  const candYear = /^\d{4}$/.test(candYearStr) ? Number(candYearStr) : null;

  const queryTitles = [
    { text: query.title, weight: 1.0, label: 'folder' },
    ...(query.nfoTitle ? [{ text: query.nfoTitle, weight: 1.0, label: 'nfo' }] : []),
    ...query.altTitles.map((text) => ({ text, weight: 0.97, label: 'alt' })),
  ];
  const candTitles = [candTitle, ...(candOrig && candOrig !== candTitle ? [candOrig] : [])].filter(Boolean);

  let bestSim = 0;
  let bestQuery = query.title;
  let bestCand = candTitle;
  let usedAlt = false;

  for (const qt of queryTitles) {
    for (const ct of candTitles) {
      const s = titleSimilarity(qt.text, ct) * qt.weight;
      if (s > bestSim) {
        bestSim = s;
        bestQuery = qt.text;
        bestCand = ct;
        usedAlt = qt.label === 'alt';
      }
    }
  }

  let score = bestSim * 65;
  const signals: string[] = [];
  if (bestSim >= 0.96) signals.push(usedAlt ? 'Filename/alt title match' : 'Exact title');
  else if (bestSim >= 0.8) signals.push('Strong title match');

  // Sequel number guard: prevent "Dune" matching "Dune: Part Two" or "Shrek 2" matching "Shrek 3".
  const qSeq = sequelNumbers(canonicalize(bestQuery));
  const cSeq = sequelNumbers(canonicalize(bestCand));
  if ((qSeq.length || cSeq.length) && qSeq.join(',') !== cSeq.join(',')) {
    score -= 28;
    signals.push('Sequel mismatch');
  }

  // Year signal.
  const effectiveYear = query.year ?? query.nfoYear ?? null;
  let yearDelta: number | null = null;
  if (effectiveYear !== null && candYear !== null) {
    yearDelta = Math.abs(effectiveYear - candYear);
    if (yearDelta === 0) {
      score += 25;
      signals.push('Exact year');
    } else if (yearDelta === 1) {
      score += 17;
      signals.push('Year ±1');
    } else if (yearDelta === 2) {
      score += 5;
      signals.push('Year ±2');
    } else if (yearDelta <= 5) {
      score -= 16;
    } else {
      score -= 26;
    }
  } else if (effectiveYear === null && candYear !== null) {
    // No year on disk: slightly cap confidence via smaller ceiling, rely on title + popularity + margin.
    score += 4;
  }

  // Country disambiguation (especially TV: "The Office (US)" vs "The Office (UK)").
  if (query.country && cand.origin_country?.length) {
    if (cand.origin_country.includes(query.country)) {
      score += 15;
      signals.push(`Country (${query.country})`);
    } else {
      score -= 24;
      signals.push(`Country conflict (${cand.origin_country[0]})`);
    }
  }

  // Popularity & vote-count tie-breaker (bounded 0–10 so it resolves duplicates/shorts without beating better titles).
  const votes = cand.vote_count ?? 0;
  const pop = cand.popularity ?? 0;
  const popBonus = Math.min(10, Math.log10(votes + 1) * 2.1 + Math.log10(pop + 1) * 1.1);
  score += popBonus;
  // Obscure zero-vote entry penalty when we have no year to confirm it.
  if (effectiveYear === null && votes === 0 && pop < 1) score -= 8;
  // Slightly prefer matching kind's primary name over original when tied.
  if (kind === 'series' && bestSim < 0.6) score -= 10;

  return { score: Math.max(0, Math.min(100, Math.round(score))), titleSim: bestSim, yearDelta, signals };
}

function toTmdbCandidate(cand: TmdbSearchRow, kind: 'movie' | 'series', score: number): MatchCandidate {
  const ns = kind === 'movie' ? 'movie' : 'tv';
  const date = cand.release_date || cand.first_air_date || '';
  const title = cand.title ?? cand.name ?? 'Untitled';
  const originalTitle = cand.original_title ?? cand.original_name ?? null;
  const rating = cand.vote_average && (cand.vote_count ?? 1) > 0 ? Math.round(cand.vote_average * 10) / 10 : null;
  return {
    provider: 'tmdb',
    id: String(cand.id),
    title,
    originalTitle: originalTitle && originalTitle !== title ? originalTitle : null,
    year: /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null,
    posterPath: cand.poster_path ?? null,
    overview: cand.overview ? cand.overview.slice(0, 240) : null,
    rating,
    countries: cand.origin_country ?? [],
    score,
    aliases: [{ provider: 'tmdb', namespace: ns, value: String(cand.id) }],
  };
}

// ---------- Multi-stage TMDB & MusicBrainz matcher ----------

export type MatchOutcome = {
  confidence: MatchConfidence;
  match: MatchCandidate | null;
  alternatives: MatchCandidate[];
  signals: string[];
  reason: string;
};

type CacheBag = {
  search: Map<string, Promise<TmdbSearchRow[]>>;
  find: Map<string, Promise<{ movie_results: TmdbSearchRow[]; tv_results: TmdbSearchRow[] }>>;
  detail: Map<string, Promise<TmdbSearchRow | null>>;
};

export function createMatchCache(): CacheBag {
  return { search: new Map(), find: new Map(), detail: new Map() };
}

async function cachedTmdbSearch(tmdb: Tmdb, cache: CacheBag, type: 'movie' | 'tv', query: string, year?: number | null): Promise<TmdbSearchRow[]> {
  const q = query.trim();
  if (!q) return [];
  const key = `${type}:${q.toLowerCase()}:${year ?? ''}`;
  let p = cache.search.get(key);
  if (!p) {
    const params: Record<string, string> = { query: q };
    if (year) params[type === 'movie' ? 'year' : 'first_air_date_year'] = String(year);
    p = tmdb.get<{ results?: TmdbSearchRow[] }>(`/search/${type}`, params)
      .then((r) => r.results ?? [])
      .catch(() => []);
    cache.search.set(key, p);
  }
  return p;
}

async function cachedTmdbFind(tmdb: Tmdb, cache: CacheBag, value: string, source: 'imdb_id' | 'tvdb_id') {
  const key = `${source}:${value}`;
  let p = cache.find.get(key);
  if (!p) {
    p = tmdb.find(value, source)
      .then((r) => ({
        movie_results: (r.movie_results ?? []) as TmdbSearchRow[],
        tv_results: (r.tv_results ?? []) as TmdbSearchRow[],
      }))
      .catch(() => ({ movie_results: [], tv_results: [] }));
    cache.find.set(key, p);
  }
  return p;
}

async function cachedTmdbDetail(tmdb: Tmdb, cache: CacheBag, type: 'movie' | 'tv', id: string): Promise<TmdbSearchRow | null> {
  const key = `${type}:${id}`;
  let p = cache.detail.get(key);
  if (!p) {
    p = tmdb.get<TmdbSearchRow>(`/${type}/${id}`)
      .catch(() => null);
    cache.detail.set(key, p);
  }
  return p;
}

/**
 * Multi-stage matcher for one discovered movie/TV folder or loose file.
 * Stage 1: Deterministic IDs from folder name, filename, or .nfo.
 * Stage 2: Cascading TMDB queries (clean title + year -> title without year -> alt/filename titles -> normalized variants).
 * Stage 3: Multi-signal ranking + margin ambiguity detection.
 */
export async function matchVideoItem(
  tmdb: Tmdb | undefined,
  item: {
    kind: 'movie' | 'series';
    parsedTitle: string;
    parsedYear: number | null;
    parsedCountry: string | null;
    altTitles: string[];
    embeddedAliases: Alias[];
    nfoSource: boolean;
    nfoTitle?: string | null;
    nfoYear?: number | null;
  },
  cache: CacheBag = createMatchCache(),
): Promise<MatchOutcome> {
  const type = item.kind === 'movie' ? 'movie' : 'tv';

  // Stage 1: Deterministic ID resolution (folder tag, filename tag, or .nfo).
  if (item.embeddedAliases.length) {
    const tmdbAlias = item.embeddedAliases.find((a) => a.provider === 'tmdb');
    const imdbAlias = item.embeddedAliases.find((a) => a.provider === 'imdb');
    const tvdbAlias = item.embeddedAliases.find((a) => a.provider === 'tvdb');
    const srcLabel = item.nfoSource ? 'NFO ID' : 'Embedded ID';

    if (tmdb && tmdbAlias) {
      const detail = await cachedTmdbDetail(tmdb, cache, type, tmdbAlias.value);
      if (detail) {
        const cand = toTmdbCandidate(detail, item.kind, 100);
        cand.aliases = mergeAliases(cand.aliases, item.embeddedAliases);
        return { confidence: 'exact', match: cand, alternatives: [], signals: [srcLabel, `TMDB #${tmdbAlias.value}`], reason: '' };
      }
    }
    if (tmdb && (imdbAlias || tvdbAlias)) {
      const lookups: [Alias, 'imdb_id' | 'tvdb_id'][] = [];
      if (imdbAlias) lookups.push([imdbAlias, 'imdb_id']);
      if (tvdbAlias) lookups.push([tvdbAlias, 'tvdb_id']);
      for (const [al, src] of lookups) {
        const found = await cachedTmdbFind(tmdb, cache, al.value, src);
        const hit = (type === 'movie' ? found.movie_results : found.tv_results)[0];
        if (hit) {
          const cand = toTmdbCandidate(hit, item.kind, 99);
          cand.aliases = mergeAliases(cand.aliases, item.embeddedAliases);
          return { confidence: 'exact', match: cand, alternatives: [], signals: [srcLabel, `${al.provider.toUpperCase()} ${al.value}`], reason: '' };
        }
      }
    }
    // Even without TMDB configured, an embedded ID is still an exact ID match!
    const primary = tmdbAlias ?? tvdbAlias ?? imdbAlias!;
    return {
      confidence: 'exact',
      match: {
        provider: 'tmdb',
        id: tmdbAlias?.value ?? primary.value,
        title: item.nfoTitle || item.parsedTitle,
        year: item.parsedYear ?? item.nfoYear ?? null,
        score: 99,
        aliases: item.embeddedAliases,
      },
      alternatives: [],
      signals: [srcLabel, `${primary.provider.toUpperCase()} ${primary.value}`],
      reason: '',
    };
  }

  if (!tmdb) {
    return {
      confidence: 'unmatched',
      match: null,
      alternatives: [],
      signals: [],
      reason: 'TMDB is not configured. Configure TMDB or embed IDs like {tmdb-123} in folder names.',
    };
  }

  // Stage 2: Cascading TMDB queries (early exit as soon as we have a very strong match).
  const byId = new Map<number, TmdbSearchRow>();
  const addRows = (rows: TmdbSearchRow[]) => {
    for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r);
  };

  const primaryYear = item.parsedYear ?? item.nfoYear ?? null;
  const rankAll = () =>
    [...byId.values()]
      .map((row) => ({ row, ...scoreTmdbCandidate({ title: item.parsedTitle, altTitles: item.altTitles, year: item.parsedYear, country: item.parsedCountry, nfoTitle: item.nfoTitle, nfoYear: item.nfoYear }, row, item.kind) }))
      .sort((a, b) => b.score - a.score || (b.row.vote_count ?? 0) - (a.row.vote_count ?? 0));

  // Query 1: Clean folder title + year (if known).
  if (primaryYear) addRows(await cachedTmdbSearch(tmdb, cache, type, item.parsedTitle, primaryYear));
  let ranked = rankAll();

  // Query 2: Clean folder title WITHOUT year filter (rescues ±1 yr festival releases and bad year tags, or discovers remakes for margin check!).
  if (!ranked.length || ranked[0]!.score < 92 || !primaryYear) {
    addRows(await cachedTmdbSearch(tmdb, cache, type, item.parsedTitle, null));
    ranked = rankAll();
  }

  // Query 3: NFO title or alternate/filename titles when top score isn't yet locked in.
  if (!ranked.length || ranked[0]!.score < 85) {
    const extraQueries: string[] = [];
    if (item.nfoTitle && canonicalize(item.nfoTitle) !== canonicalize(item.parsedTitle)) extraQueries.push(item.nfoTitle);
    for (const alt of item.altTitles.slice(0, 3)) extraQueries.push(alt);
    // Also try hyphen-free / roman-to-arabic variant if different from parsedTitle.
    const dehyphen = item.parsedTitle.replace(/[-–—:]/g, ' ').replace(/\s+/g, ' ').trim();
    if (dehyphen.toLowerCase() !== item.parsedTitle.toLowerCase()) extraQueries.push(dehyphen);
    const romanNormalized = canonicalize(item.parsedTitle);
    if (romanNormalized !== item.parsedTitle.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()) {
      extraQueries.push(romanNormalized);
    }
    // If title has a colon/dash subtitle, also try the part before it if nothing matched at all.
    const beforeSub = item.parsedTitle.split(/\s*[:–—-]\s*/)[0]?.trim();
    if (!ranked.length && beforeSub && beforeSub.length >= 4 && beforeSub !== item.parsedTitle) extraQueries.push(beforeSub);

    const seenQ = new Set([item.parsedTitle.toLowerCase()]);
    for (const q of extraQueries) {
      if (seenQ.has(q.toLowerCase())) continue;
      seenQ.add(q.toLowerCase());
      addRows(await cachedTmdbSearch(tmdb, cache, type, q, null));
      ranked = rankAll();
      if (ranked[0] && ranked[0].score >= 92) break;
    }
  }

  if (!ranked.length) {
    return { confidence: 'unmatched', match: null, alternatives: [], signals: [], reason: `No TMDB results found for “${item.parsedTitle}”.` };
  }

  // Stage 3: Evaluate top match, runner-up margin, and confidence tier.
  const top = ranked[0]!;
  const second = ranked[1];
  const margin = second ? top.score - second.score : 99;
  const topCand = toTmdbCandidate(top.row, item.kind, top.score);
  const alternatives = ranked.slice(1, 6).filter((r) => r.score >= 25).map((r) => toTmdbCandidate(r.row, item.kind, r.score));

  if (top.score < 48 || top.titleSim < 0.42) {
    return {
      confidence: 'unmatched',
      match: null,
      alternatives: [topCand, ...alternatives].slice(0, 6),
      signals: top.signals,
      reason: `Closest result “${topCand.title}${topCand.year ? ` (${topCand.year})` : ''}” doesn’t match closely enough.`,
    };
  }

  // Check for ambiguity / conflict that should trigger user review rather than blind auto-import.
  const yearConflict = top.yearDelta !== null && top.yearDelta >= 2;
  const closeTie = second !== undefined && margin < 7 && top.score < 94;
  const sequelConflict = top.signals.includes('Sequel mismatch');
  const countryConflict = top.signals.some((s) => s.startsWith('Country conflict'));

  if (top.score >= 92 && !yearConflict && !sequelConflict && !countryConflict && margin >= 6) {
    return { confidence: 'exact', match: topCand, alternatives, signals: top.signals, reason: '' };
  }
  if (top.score >= 76 && !yearConflict && !sequelConflict && !countryConflict && !closeTie) {
    return {
      confidence: 'high',
      match: topCand,
      alternatives,
      signals: top.signals,
      reason: top.yearDelta === 1 ? `Folder says ${primaryYear}, TMDB lists ${topCand.year} (±1 yr).` : '',
    };
  }

  const reasons: string[] = [];
  if (countryConflict) reasons.push(`Country tag (${item.parsedCountry}) differs from TMDB (${topCand.countries?.[0] ?? 'unknown'}).`);
  if (sequelConflict) reasons.push('Sequel or part number differs — double-check it’s the right entry.');
  if (yearConflict) reasons.push(`Folder says ${primaryYear}, but TMDB lists ${topCand.year}.`);
  if (closeTie && second) reasons.push(`Close match with “${second.row.title ?? second.row.name} (${(second.row.release_date || second.row.first_air_date || '').slice(0, 4) || '?'})”.`);
  if (!reasons.length && primaryYear === null && top.titleSim < 0.95) reasons.push('No year on disk and title isn’t an exact match.');
  if (!reasons.length) reasons.push('Partial match — confirm this is the right title.');

  return {
    confidence: 'review',
    match: topCand,
    alternatives,
    signals: top.signals,
    reason: reasons.join(' '),
  };
}

/** Matches a music artist folder using NFO MBID or MusicBrainz search (with album-folder cross-checks). */
async function matchMusicItem(
  item: DiscoveredItem,
  fetchImpl?: typeof fetch,
): Promise<MatchOutcome> {
  const mb = musicBrainz(fetchImpl);
  const mbAlias = item.embeddedAliases.find((a) => a.provider === 'musicbrainz');
  if (mbAlias) {
    const artist = await mb.artist(mbAlias.value).catch(() => null);
    const cand: MatchCandidate = {
      provider: 'musicbrainz',
      id: artist?.mbid ?? mbAlias.value,
      title: artist?.name ?? item.nfoTitle ?? item.parsedTitle,
      year: artist?.begin ? Number(artist.begin.slice(0, 4)) || null : null,
      countries: artist?.country ? [artist.country] : [],
      disambiguation: artist?.disambiguation || null,
      score: 100,
      aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: artist?.mbid ?? mbAlias.value }],
    };
    return { confidence: 'exact', match: cand, alternatives: [], signals: [item.nfoSource ? 'NFO MBID' : 'Embedded MBID'], reason: '' };
  }

  const hits = await mb.searchArtists(item.parsedTitle, { limit: 6 }).catch(() => []);
  if (!hits.length) {
    return { confidence: 'unmatched', match: null, alternatives: [], signals: [], reason: `No MusicBrainz artist found for “${item.parsedTitle}”.` };
  }

  const scored = hits.map((a) => {
    const sim = titleSimilarity(item.parsedTitle, a.name);
    const mbScore = (a.score ?? 50) / 100;
    const score = Math.round(Math.min(100, sim * 75 + mbScore * 25));
    const cand: MatchCandidate = {
      provider: 'musicbrainz',
      id: a.mbid,
      title: a.name,
      year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
      countries: a.country ? [a.country] : [],
      disambiguation: a.disambiguation || null,
      score,
      aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
    };
    return { cand, sim };
  }).sort((a, b) => b.cand.score - a.cand.score);

  const top = scored[0]!;
  const second = scored[1];
  const alternatives = scored.slice(1, 5).map((s) => s.cand);
  const exactCount = scored.filter((s) => s.sim >= 0.96).length;

  if (top.cand.score < 50) {
    return { confidence: 'unmatched', match: null, alternatives: [top.cand, ...alternatives].slice(0, 4), signals: [], reason: `Closest artist “${top.cand.title}” doesn’t match closely enough.` };
  }
  if (top.sim >= 0.96 && exactCount === 1) {
    return { confidence: 'exact', match: top.cand, alternatives, signals: ['Exact artist name'], reason: '' };
  }
  if (top.cand.score >= 82 && (!second || top.cand.score - second.cand.score >= 10)) {
    return { confidence: 'high', match: top.cand, alternatives, signals: ['Strong artist match'], reason: '' };
  }
  return {
    confidence: 'review',
    match: top.cand,
    alternatives,
    signals: exactCount > 1 ? ['Multiple artists with same name'] : ['Partial name match'],
    reason: exactCount > 1 ? 'Multiple artists share this name — check the disambiguation or country.' : 'Confirm this is the right artist.',
  };
}

function mergeAliases(a: Alias[], b: Alias[]): Alias[] {
  const seen = new Set<string>();
  const out: Alias[] = [];
  for (const x of [...a, ...b]) {
    const k = `${x.provider}:${x.namespace}:${x.value}`;
    if (!seen.has(k)) { seen.add(k); out.push(x); }
  }
  return out;
}

// ---------- Smart Filesystem Discovery ----------

function bestQualityFromFiles(files: string[]): string | null {
  const rank: Record<string, number> = { '2160p': 5, '1080p': 4, '720p': 3, '576p': 2, '480p': 1 };
  let best: { score: number; label: string } | null = null;
  for (const f of files.slice(0, 10)) {
    const p = parse(basename(f, extname(f)));
    const r = p.resolution ? (rank[p.resolution] ?? 0) : 0;
    const parts: string[] = [];
    if (p.resolution) parts.push(p.resolution === '2160p' ? '4K' : p.resolution);
    if (p.hdr.length) parts.push(p.hdr[0] === 'dv' ? 'DV' : 'HDR');
    if (p.source) parts.push(p.source === 'remux' ? 'Remux' : p.source === 'bluray' ? 'BluRay' : p.source === 'webdl' ? 'WEB-DL' : p.source.toUpperCase());
    if (!parts.length) continue;
    const score = r * 10 + (p.source === 'remux' ? 4 : p.source === 'bluray' ? 3 : p.source === 'webdl' ? 2 : 1) + (p.hdr.length ? 2 : 0);
    if (!best || score > best.score) best = { score, label: parts.join(' ') };
  }
  return best?.label ?? null;
}

async function collectMediaFiles(dir: string, mediaRe: RegExp, maxDepth = 6): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = [];
  const walk = async (cur: string, depth: number) => {
    if (depth > maxDepth) return;
    const entries = await readdir(cur, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        if (EXTRA_DIR_RE.test(e.name)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile() && mediaRe.test(e.name)) {
        const s = await stat(full).catch(() => undefined);
        if (!s) continue;
        if (SAMPLE_RE.test(e.name) && s.size < 300 * 2 ** 20) continue;
        out.push({ path: full, size: s.size });
      }
    }
  };
  await walk(dir, 0);
  return out;
}

/** Checks if multiple loose video files in one directory look like distinct movies rather than multi-version/multi-part copies of one movie. */
function areDistinctMovies(files: string[]): boolean {
  if (files.length <= 1) return false;
  const stems = new Set<string>();
  for (const f of files) {
    const p = parse(basename(f, extname(f)));
    const c = canonicalize(p.title.replace(/\b(?:cd|disc|disk|part|pt)\s*\d+$/i, '').trim());
    if (c) stems.add(c);
  }
  return stems.size >= 2;
}

/**
 * Discovers every movie, TV show, or music artist under `rootPath`.
 * Handles standard subfolders, loose movie files at root or inside grouping folders,
 * and nested grouping folders (A-Z, Collections, Genres, 4K) up to depth 3.
 */
export async function discoverLibraryItems(
  db: pg.Pool,
  rootPath: string,
  kind: ImportKind,
  onProgress?: (discovered: number, current: string) => void,
): Promise<DiscoveredItem[]> {
  const root = rootPath.replace(/\/+$/, '') || '/';
  const rootStat = await stat(root).catch(() => undefined);
  if (!rootStat?.isDirectory()) {
    throw Object.assign(new Error(`Muse 360 can’t see a folder at ${root}. Check the path and permissions.`), { statusCode: 400 });
  }

  // Known library paths + file paths for instant "Already in library" detection.
  const [knownWorks, knownFiles] = await Promise.all([
    db.query<{ id: string; title: string; path: string }>(`select id, title, path from work where path is not null and added_at is not null and status = 'active'`),
    db.query<{ path: string; work_id: string; title: string }>(`select f.path, f.work_id, w.title from file f join work w on w.id = f.work_id where w.added_at is not null and w.status = 'active'`),
  ]);
  const workByPath = new Map(knownWorks.rows.map((w) => [w.path.replace(/\/+$/, ''), w]));
  const workByFile = new Map(knownFiles.rows.map((f) => [f.path, f]));

  const items: DiscoveredItem[] = [];

  const pushMovieDir = async (dir: string, directFiles: { path: string; size: number }[]) => {
    const allFiles = directFiles.length ? directFiles : await collectMediaFiles(dir, VIDEO_RE, 3);
    if (!allFiles.length) return;
    allFiles.sort((a, b) => b.size - a.size);
    const primary = allFiles[0]!.path;
    const name = basename(dir);
    const nfo = await readFolderNfo(dir, 'movie', primary);
    const folderIds = extractEmbeddedIds(name, 'movie');
    const fileIds = extractEmbeddedIds(basename(primary), 'movie');
    const embeddedAliases = mergeAliases(mergeAliases(folderIds, nfo.aliases), fileIds);
    const meta = extractFolderMeta(name, 'movie', primary);
    const existing = workByPath.get(dir) ?? workByFile.get(primary);
    items.push({
      id: randomUUID(),
      path: dir,
      relPath: relative(root, dir) || name,
      name,
      kind: 'movie',
      isLooseFile: false,
      fileCount: allFiles.length,
      seasonCount: 0,
      albumCount: 0,
      totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
      quality: bestQualityFromFiles(allFiles.map((f) => f.path)),
      sampleFiles: allFiles.slice(0, 3).map((f) => basename(f.path)),
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !folderIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing ? ('work_id' in existing ? existing.work_id : existing.id) : null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const pushLooseMovie = async (filePath: string, size: number) => {
    const name = basename(filePath);
    const stem = basename(filePath, extname(filePath));
    // Check matching <stem>.nfo beside the loose movie file.
    const nfoPath = join(dirname(filePath), `${stem}.nfo`);
    const nfoText = await readFile(nfoPath, 'utf8').catch(() => '');
    const nfo = nfoText ? parseNfoContent(nfoText, 'movie') : { aliases: [] };
    const fileIds = extractEmbeddedIds(name, 'movie');
    const embeddedAliases = mergeAliases(fileIds, nfo.aliases);
    const meta = extractFolderMeta(stem, 'movie');
    const existing = workByFile.get(filePath);
    items.push({
      id: randomUUID(),
      path: filePath,
      relPath: relative(root, filePath) || name,
      name,
      kind: 'movie',
      isLooseFile: true,
      fileCount: 1,
      seasonCount: 0,
      albumCount: 0,
      totalBytes: size,
      quality: bestQualityFromFiles([filePath]),
      sampleFiles: [name],
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !fileIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing?.work_id ?? null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const walkMovies = async (dir: string, depth: number) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = entries.filter((e) => e.isDirectory() && !EXTRA_DIR_RE.test(e.name));
    const directVideos: { path: string; size: number }[] = [];
    for (const e of entries) {
      if (!e.isFile() || !VIDEO_RE.test(e.name)) continue;
      const full = join(dir, e.name);
      const s = await stat(full).catch(() => undefined);
      if (!s) continue;
      if (SAMPLE_RE.test(e.name) && s.size < 300 * 2 ** 20) continue;
      directVideos.push({ path: full, size: s.size });
    }

    // At root level (depth 0): every loose video file is its own loose movie; every subdir is inspected.
    if (depth === 0) {
      for (const v of directVideos) await pushLooseMovie(v.path, v.size);
      for (const d of subdirs) await walkMovies(join(dir, d.name), 1);
      return;
    }

    // Inside a subdir (depth >= 1):
    // Case A: Contains direct video files. If they are multiple distinct movies AND there are no extra movie markers,
    // treat it as a flat genre/collection folder; otherwise it's a single movie folder!
    if (directVideos.length > 0) {
      if (areDistinctMovies(directVideos.map((v) => v.path))) {
        for (const v of directVideos) await pushLooseMovie(v.path, v.size);
        if (depth < 3) for (const d of subdirs) await walkMovies(join(dir, d.name), depth + 1);
      } else {
        await pushMovieDir(dir, directVideos);
      }
      return;
    }

    // Case B: No direct videos, only subdirs -> grouping folder (e.g., "A", "Marvel", "4K") or empty folder.
    if (subdirs.length > 0 && depth < 3) {
      for (const d of subdirs) await walkMovies(join(dir, d.name), depth + 1);
    } else if (subdirs.length > 0) {
      // Depth limit reached: collect any videos inside as one movie folder.
      await pushMovieDir(dir, []);
    }
  };

  const walkSeries = async (dir: string, depth: number) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const subdirs = entries.filter((e) => e.isDirectory() && !EXTRA_DIR_RE.test(e.name));

    if (depth === 0) {
      for (const d of subdirs) await walkSeries(join(dir, d.name), 1);
      return;
    }

    const directVideos = entries.filter((e) => e.isFile() && VIDEO_RE.test(e.name) && !SAMPLE_RE.test(e.name));
    const hasSeasonDirs = subdirs.some((d) => SEASON_DIR_RE.test(d.name));
    const hasTvshowNfo = entries.some((e) => e.isFile() && e.name.toLowerCase() === 'tvshow.nfo');
    const hasEpisodeFiles = directVideos.some((f) => EPISODE_FILE_RE.test(f.name));

    // If it has no season folders, no tvshow.nfo, no direct videos, and has child folders, it's a grouping folder (e.g. "/tv/Anime" or "/tv/A").
    if (!hasSeasonDirs && !hasTvshowNfo && !directVideos.length && subdirs.length > 0 && depth < 2) {
      // Peek: if any child itself has Season folders or video files, recurse as a grouping folder!
      let looksLikeGroup = false;
      for (const child of subdirs.slice(0, 5)) {
        const sub = await readdir(join(dir, child.name), { withFileTypes: true }).catch(() => []);
        if (sub.some((x) => (x.isDirectory() && SEASON_DIR_RE.test(x.name)) || (x.isFile() && (VIDEO_RE.test(x.name) || x.name.toLowerCase() === 'tvshow.nfo')))) {
          looksLikeGroup = true;
          break;
        }
      }
      if (looksLikeGroup) {
        for (const d of subdirs) await walkSeries(join(dir, d.name), depth + 1);
        return;
      }
    }

    if (!hasSeasonDirs && !hasTvshowNfo && !hasEpisodeFiles && !directVideos.length && !subdirs.length) return;
    const allFiles = await collectMediaFiles(dir, VIDEO_RE, 4);
    if (!allFiles.length) return;

    const name = basename(dir);
    const nfo = await readFolderNfo(dir, 'series');
    const folderIds = extractEmbeddedIds(name, 'series');
    const sampleEp = allFiles[0]!.path;
    const embeddedAliases = mergeAliases(folderIds, nfo.aliases);
    const meta = extractFolderMeta(name, 'series', sampleEp);

    // Count distinct seasons from directory names or parsed filenames.
    const seasons = new Set<number>();
    for (const d of subdirs) {
      const m = d.name.match(/^(?:season[\s._-]*|s)(\d{1,2})$/i);
      if (m) seasons.add(Number(m[1]));
      else if (/^specials?$/i.test(d.name)) seasons.add(0);
    }
    if (!seasons.size) {
      for (const f of allFiles.slice(0, 60)) {
        const p = parse(basename(f.path, extname(f.path)));
        if (p.season !== undefined) seasons.add(p.season);
      }
    }

    const existing = workByPath.get(dir) ?? workByFile.get(sampleEp);
    items.push({
      id: randomUUID(),
      path: dir,
      relPath: relative(root, dir) || name,
      name,
      kind: 'series',
      isLooseFile: false,
      fileCount: allFiles.length,
      seasonCount: seasons.size || 1,
      albumCount: 0,
      totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
      quality: bestQualityFromFiles(allFiles.map((f) => f.path)),
      sampleFiles: allFiles.slice(0, 3).map((f) => basename(f.path)),
      parsedTitle: meta.title,
      parsedYear: meta.year,
      parsedCountry: meta.country,
      altTitles: meta.altTitles,
      embeddedAliases,
      nfoSource: nfo.aliases.length > 0 && !folderIds.length,
      nfoTitle: nfo.title ?? null,
      nfoYear: nfo.year ?? null,
      alreadyInLibrary: Boolean(existing),
      existingWorkId: existing ? ('work_id' in existing ? existing.work_id : existing.id) : null,
      existingTitle: existing?.title ?? null,
    });
    onProgress?.(items.length, name);
  };

  const walkMusic = async (dir: string) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !EXTRA_DIR_RE.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const full = join(dir, e.name);
      const allFiles = await collectMediaFiles(full, AUDIO_RE, 4);
      if (!allFiles.length) continue;
      const subdirs = (await readdir(full, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
      const nfo = await readFolderNfo(full, 'music');
      const folderIds = extractEmbeddedIds(e.name, 'music');
      const embeddedAliases = mergeAliases(folderIds, nfo.aliases);
      const meta = extractFolderMeta(e.name, 'music');
      const existing = workByPath.get(full);
      items.push({
        id: randomUUID(),
        path: full,
        relPath: relative(root, full) || e.name,
        name: e.name,
        kind: 'music',
        isLooseFile: false,
        fileCount: allFiles.length,
        seasonCount: 0,
        albumCount: subdirs.length || 1,
        totalBytes: allFiles.reduce((s, f) => s + f.size, 0),
        quality: extname(allFiles[0]!.path).replace(/^\./, '').toUpperCase() || null,
        sampleFiles: subdirs.slice(0, 3).map((d) => d.name),
        parsedTitle: meta.title,
        parsedYear: null,
        parsedCountry: null,
        altTitles: [],
        embeddedAliases,
        nfoSource: nfo.aliases.length > 0 && !folderIds.length,
        nfoTitle: nfo.title ?? null,
        nfoYear: null,
        alreadyInLibrary: Boolean(existing),
        existingWorkId: existing?.id ?? null,
        existingTitle: existing?.title ?? null,
      });
      onProgress?.(items.length, e.name);
    }
  };

  if (kind === 'movie') await walkMovies(root, 0);
  else if (kind === 'series') await walkSeries(root, 0);
  else await walkMusic(root);

  return items;
}

// ---------- Live Scan Session Manager ----------

const sessions = new Map<string, ScanSession>();
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function pruneSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.finishedAt && now - s.finishedAt > SESSION_TTL_MS) sessions.delete(id);
  }
  while (sessions.size > 20) {
    const oldest = sessions.keys().next().value;
    if (oldest) sessions.delete(oldest);
    else break;
  }
}

export function sessionSummary(s: ScanSession) {
  const elapsedMs = (s.finishedAt ?? Date.now()) - s.startedAt;
  const rate = s.processed > 0 ? elapsedMs / s.processed : 0;
  const remaining = Math.max(0, s.total - s.processed);
  return {
    id: s.id,
    path: s.path,
    kind: s.kind,
    phase: s.phase,
    error: s.error,
    processed: s.processed,
    total: s.total,
    current: s.current,
    counts: s.counts,
    elapsedMs,
    etaMs: s.phase === 'matching' && rate > 0 ? Math.round(rate * remaining) : 0,
    importResult: s.importResult,
  };
}

export function getLibraryScan(id: string): ScanSession | undefined {
  return sessions.get(id);
}

export function cancelLibraryScan(id: string): boolean {
  const s = sessions.get(id);
  if (!s) return false;
  s.cancelled = true;
  if (s.phase === 'discovering' || s.phase === 'matching') {
    s.phase = 'cancelled';
    s.finishedAt = Date.now();
    publish('library-import', sessionSummary(s));
  }
  return true;
}

/** Starts an asynchronous discover + match scan session, streaming live updates via SSE. */
export async function startLibraryScan(
  db: pg.Pool,
  tmdb: Tmdb | undefined,
  opts: { path: string; kind: ImportKind; fetch?: typeof fetch },
): Promise<ScanSession> {
  const cleanPath = opts.path.replace(/\/+$/, '') || '/';
  if (!isAbsolute(cleanPath)) throw Object.assign(new Error('Use a full path starting with /, like /media/movies.'), { statusCode: 400 });
  const st = await stat(cleanPath).catch(() => undefined);
  if (!st?.isDirectory()) throw Object.assign(new Error(`Muse 360 can’t see a folder at ${cleanPath}. Check the path and permissions.`), { statusCode: 400 });

  pruneSessions();
  const session: ScanSession = {
    id: randomUUID(),
    path: cleanPath,
    kind: opts.kind,
    phase: 'discovering',
    startedAt: Date.now(),
    processed: 0,
    total: 0,
    current: cleanPath,
    counts: { total: 0, exact: 0, high: 0, review: 0, unmatched: 0, alreadyInLibrary: 0 },
    items: [],
    cancelled: false,
  };
  sessions.set(session.id, session);
  publish('library-import', sessionSummary(session));

  // Run discovery & matching asynchronously so HTTP returns immediately and streams progress.
  void runScanSession(db, tmdb, session, opts.fetch);
  return session;
}

async function runScanSession(db: pg.Pool, tmdb: Tmdb | undefined, session: ScanSession, fetchImpl?: typeof fetch) {
  let lastEmit = 0;
  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 150) return;
    lastEmit = now;
    publish('library-import', sessionSummary(session));
  };

  try {
    const discovered = await discoverLibraryItems(db, session.path, session.kind, (n, cur) => {
      session.total = n;
      session.counts.total = n;
      session.current = cur;
      emit();
    });
    if (session.cancelled) return;

    session.total = discovered.length;
    session.counts.total = discovered.length;
    session.phase = 'matching';
    session.items = new Array(discovered.length);
    emit(true);

    const cache = createMatchCache();
    const concurrency = session.kind === 'music' ? 1 : 6;
    let nextIdx = 0;

    const worker = async () => {
      while (!session.cancelled) {
        const idx = nextIdx++;
        if (idx >= discovered.length) return;
        const item = discovered[idx]!;
        session.current = item.name;

        let outcome: MatchOutcome;
        if (item.alreadyInLibrary) {
          outcome = {
            confidence: 'exact',
            match: item.existingTitle ? {
              provider: session.kind === 'music' ? 'musicbrainz' : 'tmdb',
              id: item.existingWorkId ?? '',
              title: item.existingTitle,
              year: item.parsedYear,
              score: 100,
              aliases: [],
            } : null,
            alternatives: [],
            signals: ['Already in library'],
            reason: '',
          };
          session.counts.alreadyInLibrary++;
        } else {
          outcome = session.kind === 'music'
            ? await matchMusicItem(item, fetchImpl)
            : await matchVideoItem(tmdb, { ...item, kind: session.kind }, cache);
          if (outcome.confidence === 'exact') session.counts.exact++;
          else if (outcome.confidence === 'high') session.counts.high++;
          else if (outcome.confidence === 'review') session.counts.review++;
          else session.counts.unmatched++;
        }

        session.items[idx] = { ...item, ...outcome };
        session.processed++;
        emit();
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, discovered.length)) }, () => worker()));
    if (session.cancelled) return;

    session.phase = 'ready';
    session.finishedAt = Date.now();
    session.current = '';
    emit(true);
  } catch (err) {
    session.phase = 'error';
    session.error = (err as Error).message;
    session.finishedAt = Date.now();
    emit(true);
  }
}

// ---------- Inline Manual Match Search (supports names, years, TMDB/IMDb/TVDB IDs, and MusicBrainz) ----------

export async function searchCandidates(
  tmdb: Tmdb | undefined,
  kind: ImportKind,
  rawQuery: string,
  fetchImpl?: typeof fetch,
): Promise<MatchCandidate[]> {
  const q = rawQuery.trim();
  if (!q) return [];

  if (kind === 'music') {
    const mb = musicBrainz(fetchImpl);
    if (new RegExp(`^${UUID_RE}$`, 'i').test(q)) {
      const a = await mb.artist(q).catch(() => null);
      if (!a) return [];
      return [{
        provider: 'musicbrainz', id: a.mbid, title: a.name,
        year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
        countries: a.country ? [a.country] : [], disambiguation: a.disambiguation || null,
        score: 100, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
      }];
    }
    const hits = await mb.searchArtists(q, { limit: 10 }).catch(() => []);
    return hits.map((a) => ({
      provider: 'musicbrainz', id: a.mbid, title: a.name,
      year: a.begin ? Number(a.begin.slice(0, 4)) || null : null,
      countries: a.country ? [a.country] : [], disambiguation: a.disambiguation || null,
      score: a.score ?? 80, aliases: [{ provider: 'musicbrainz', namespace: 'artist', value: a.mbid }],
    }));
  }

  if (!tmdb) return [];
  const type = kind === 'movie' ? 'movie' : 'tv';
  const cache = createMatchCache();

  // Direct ID shortcuts: "tmdb:550", "550", "tt0137523", "imdb:tt0137523", "tvdb:81189"
  const tmdbId = q.match(/^(?:tmdb[:#-]?)?(\d{1,8})$/i)?.[1];
  if (tmdbId) {
    const d = await cachedTmdbDetail(tmdb, cache, type, tmdbId);
    if (d) return [toTmdbCandidate(d, kind, 100)];
  }
  const imdbId = q.match(/^(?:imdb[:#-]?)?(tt\d{6,10})$/i)?.[1]?.toLowerCase();
  if (imdbId) {
    const f = await cachedTmdbFind(tmdb, cache, imdbId, 'imdb_id');
    const rows = type === 'movie' ? f.movie_results : f.tv_results;
    if (rows.length) {
      return rows.map((r) => {
        const c = toTmdbCandidate(r, kind, 100);
        c.aliases = mergeAliases(c.aliases, [{ provider: 'imdb', namespace: kind === 'movie' ? 'movie' : 'series', value: imdbId }]);
        return c;
      });
    }
  }
  const tvdbId = q.match(/^tvdb[:#-]?(\d{1,8})$/i)?.[1];
  if (tvdbId) {
    const f = await cachedTmdbFind(tmdb, cache, tvdbId, 'tvdb_id');
    const rows = type === 'movie' ? f.movie_results : f.tv_results;
    if (rows.length) {
      return rows.map((r) => {
        const c = toTmdbCandidate(r, kind, 100);
        c.aliases = mergeAliases(c.aliases, [{ provider: 'tvdb', namespace: kind === 'movie' ? 'movie' : 'series', value: tvdbId }]);
        return c;
      });
    }
  }

  // Extract optional trailing year like "Dune 2021" or "The Office (2005)"
  const yearMatch = q.match(/^(.*?)\s*\(?((?:19|20)\d{2})\)?$/);
  const queryTitle = yearMatch && yearMatch[1]!.trim().length >= 2 ? yearMatch[1]!.trim() : q;
  const queryYear = yearMatch && yearMatch[1]!.trim().length >= 2 ? Number(yearMatch[2]) : null;

  const rows = await cachedTmdbSearch(tmdb, cache, type, queryTitle, queryYear);
  const fallback = queryYear && rows.length < 3 ? await cachedTmdbSearch(tmdb, cache, type, queryTitle, null) : [];
  const deduped = new Map<number, TmdbSearchRow>();
  for (const r of [...rows, ...fallback]) if (!deduped.has(r.id)) deduped.set(r.id, r);
  return [...deduped.values()].slice(0, 12).map((r) => {
    const s = scoreTmdbCandidate({ title: queryTitle, altTitles: [], year: queryYear, country: null }, r, kind);
    return toTmdbCandidate(r, kind, s.score);
  });
}

// ---------- Safe Server Folder Browser ----------

export async function browseDirectories(db: pg.Pool, rawPath?: string) {
  const roots = (await db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder order by path`)).rows;
  const common = ['/media', '/data', '/mnt', '/volumes', '/Volumes', '/movies', '/tv', '/music'];
  const quick: { path: string; label: string; kind?: string }[] = roots.map((r) => ({ path: r.path, label: r.path, kind: r.kind }));
  const seen = new Set(quick.map((q) => q.path));
  for (const p of common) {
    if (seen.has(p)) continue;
    const s = await stat(p).catch(() => undefined);
    if (s?.isDirectory()) { seen.add(p); quick.push({ path: p, label: p }); }
  }

  const target = rawPath && isAbsolute(rawPath) ? resolvePath(rawPath) : (quick[0]?.path ?? '/');
  const st = await stat(target).catch(() => undefined);
  if (!st?.isDirectory()) throw Object.assign(new Error(`Folder not found: ${target}`), { statusCode: 400 });

  const entries = (await readdir(target, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 300)
    .map((e) => ({ name: e.name, path: join(target, e.name) }));

  const parent = target === '/' ? null : dirname(target);
  return { path: target, parent, entries, quick };
}

// ---------- Bulk Apply (fast, idempotent, safe loose-file organizer) ----------

const sanitizeFolder = (s: string) =>
  s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').replace(/\.+$/, '').trim();

/** Moves a loose movie file (and matching stem sidecars like .srt/.nfo) into `<root>/<Title> (<Year>)/`. Never overwrites. */
async function organizeLooseMovieFile(rootPath: string, filePath: string, title: string, year: number | null): Promise<{ dir: string; filePath: string; moved: boolean }> {
  const label = sanitizeFolder(year ? `${title} (${year})` : title) || sanitizeFolder(basename(filePath, extname(filePath)));
  const targetDir = join(rootPath, label);
  const targetFile = join(targetDir, basename(filePath));
  if (targetFile === filePath) return { dir: targetDir, filePath, moved: false };
  if (await stat(targetFile).catch(() => undefined)) return { dir: dirname(filePath), filePath, moved: false };

  await mkdir(targetDir, { recursive: true });
  await rename(filePath, targetFile);

  // Bring along sidecar subtitles / nfo / artwork with the exact same stem.
  const srcDir = dirname(filePath);
  const stem = basename(filePath, extname(filePath));
  const siblings = await readdir(srcDir, { withFileTypes: true }).catch(() => []);
  for (const e of siblings) {
    if (!e.isFile()) continue;
    if (!e.name.startsWith(`${stem}.`)) continue;
    if (e.name === basename(filePath)) continue;
    const ext = extname(e.name).toLowerCase();
    if (!/^\.(srt|ass|ssa|sub|idx|vtt|nfo|jpg|jpeg|png|webp)$/.test(ext)) continue;
    const dst = join(targetDir, e.name);
    if (!(await stat(dst).catch(() => undefined))) {
      await rename(join(srcDir, e.name), dst).catch(() => undefined);
    }
  }
  return { dir: targetDir, filePath: targetFile, moved: true };
}

/** Imports confirmed items from a Library Import review into MUSE. Idempotent and safe (never deletes files). */
export async function applyLibraryImport(
  db: pg.Pool,
  input: ApplyLibraryInput,
  opts: { watchRoots?: () => void; fetch?: typeof fetch } = {},
) {
  const rootPath = input.rootPath.replace(/\/+$/, '') || '/';
  const session = input.sessionId ? sessions.get(input.sessionId) : undefined;
  if (session) {
    session.phase = 'importing';
    session.processed = 0;
    session.total = input.items.length;
    publish('library-import', sessionSummary(session));
  }

  // Register root folder if requested (or look up existing one).
  let rootFolderId: string | null = null;
  if (input.addRootFolder !== false) {
    const { rows: [r] } = await db.query<{ id: string }>(
      `insert into root_folder (path, kind) values ($1, $2) on conflict (path) do update set path = excluded.path returning id`,
      [rootPath, input.kind],
    );
    rootFolderId = r!.id;
    opts.watchRoots?.();
  } else {
    const { rows: [r] } = await db.query<{ id: string }>(`select id from root_folder where path = $1`, [rootPath]);
    rootFolderId = r?.id ?? null;
  }

  let imported = 0;
  let skipped = 0;
  let totalFiles = 0;
  let moved = 0;
  const failed: string[] = [];
  const workKind = input.kind === 'music' ? 'artist' : input.kind;
  const mediaRe = input.kind === 'music' ? AUDIO_RE : VIDEO_RE;
  const mb = input.kind === 'music' ? musicBrainz(opts.fetch) : undefined;

  let lastEmit = 0;
  for (let i = 0; i < input.items.length; i++) {
    const it = input.items[i]!;
    const monitored = it.monitored ?? input.monitored ?? true;
    const targetId = it.targetId !== undefined ? it.targetId : (input.targetId ?? null);

    try {
      let itemPath = it.path;
      let workPath: string | null = it.isLooseFile ? null : it.path;
      let filesToRecord: { path: string; size: number; mtime: Date }[] = [];

      if (it.isLooseFile) {
        if (input.organizeLooseFiles && input.kind === 'movie') {
          const org = await organizeLooseMovieFile(rootPath, it.path, it.match.title, it.match.year ?? null);
          itemPath = org.filePath;
          if (org.moved) {
            workPath = org.dir;
            moved++;
          }
        }
        const s = await stat(itemPath).catch(() => undefined);
        if (s?.isFile()) filesToRecord = [{ path: itemPath, size: s.size, mtime: s.mtime }];
      } else {
        const found = await collectMediaFiles(itemPath, mediaRe, input.kind === 'series' ? 4 : 3);
        filesToRecord = await Promise.all(found.map(async (f) => {
          const s = await stat(f.path).catch(() => undefined);
          return { path: f.path, size: f.size, mtime: s?.mtime ?? new Date() };
        }));
      }

      // Avoid unique-path conflict if another work already claims this exact folder.
      const aliases: Alias[] = it.match.aliases?.length
        ? it.match.aliases
        : [{
          provider: it.match.provider,
          namespace: it.match.provider === 'musicbrainz' ? 'artist' : input.kind === 'movie' ? 'movie' : 'tv',
          value: String(it.match.id),
        }];

      if (workPath) {
        const holder = (await db.query<{ id: string }>(`select id from work where path = $1`, [workPath])).rows[0]?.id;
        if (holder) {
          // Already imported at this path; ensure aliases/target/monitoring are updated.
          const { id } = await upsertWork(db, { kind: workKind, title: it.match.title, year: it.match.year ?? null, aliases, monitored });
          if (id !== holder) workPath = null;
        }
      }

      const { id: workId, created } = await upsertWork(db, {
        kind: workKind,
        title: it.match.title,
        year: it.match.year ?? null,
        aliases,
        path: workPath,
        rootFolderId,
        monitored,
      });

      if (targetId) {
        await db.query(`update work set target_id = $2 where id = $1`, [workId, targetId]);
      }

      // Seed quick poster/overview metadata if available so the library grid looks rich immediately.
      if (it.match.posterPath || it.match.overview) {
        const patch: Record<string, unknown> = {};
        if (it.match.posterPath) patch.poster_path = it.match.posterPath;
        if (it.match.overview) patch.overview = it.match.overview;
        await db.query(`update work set metadata = metadata || $2::jsonb where id = $1`, [workId, patch]);
      }

      // Batch-insert discovered media files.
      if (filesToRecord.length) {
        const factsList = filesToRecord.map((f) => {
          const own = parse(basename(f.path).replace(/\.[^.]+$/, ''));
          const facts = own.resolution || own.episodes ? own : { ...parse(basename(dirname(f.path))), ...own };
          return JSON.stringify(facts);
        });
        await db.query(
          `insert into file (work_id, path, size, mtime, release_title, facts)
           select $1, p, s, m, r, f::jsonb from unnest($2::text[], $3::bigint[], $4::timestamptz[], $5::text[], $6::text[]) as t(p, s, m, r, f)
           on conflict (path) do update set work_id = excluded.work_id, size = excluded.size, mtime = excluded.mtime`,
          [workId, filesToRecord.map((f) => f.path), filesToRecord.map((f) => f.size), filesToRecord.map((f) => f.mtime), filesToRecord.map((f) => basename(f.path)), factsList],
        );
        totalFiles += filesToRecord.length;
      }

      await resolveAttention(db, `unmatched:${it.path}`);

      if (input.kind === 'movie' || input.kind === 'series') {
        if (input.kind === 'series') {
          const { mapFileUnits } = await import('./scanner.ts');
          await mapFileUnits(db, workId);
        }
        await enqueue(db, 'refresh-metadata', { workId }, { dedupeKey: `refresh-metadata:${workId}` });
      } else if (input.kind === 'music' && mb) {
        await syncAlbums(db, mb, workId).catch(() => 0);
        await mapMusicFiles(db, workId).catch(() => undefined);
      }

      if (created) imported++;
      else skipped++;
    } catch (err) {
      failed.push(`${basename(it.path)}: ${(err as Error).message}`);
    }

    if (session) {
      session.processed = i + 1;
      session.current = it.match.title;
      const now = Date.now();
      if (now - lastEmit > 150) {
        lastEmit = now;
        publish('library-import', sessionSummary(session));
      }
    }
  }

  if (rootFolderId) await resolveAttention(db, `loose-files:${rootFolderId}`);

  const result = { imported, skipped, files: totalFiles, moved, failed, rootFolderId };
  await logActivity(db, {
    kind: 'library-import',
    message: `Imported ${imported} ${input.kind === 'movie' ? 'movie' : input.kind === 'series' ? 'show' : 'artist'}${imported === 1 ? '' : 's'} (${totalFiles} files)${moved ? `, organized ${moved} loose file${moved === 1 ? '' : 's'}` : ''} from ${rootPath}`,
    data: result,
  });

  if (session) {
    session.phase = 'done';
    session.importResult = result;
    session.finishedAt = Date.now();
    session.current = '';
    publish('library-import', sessionSummary(session));
  }
  return result;
}
