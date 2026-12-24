import { send, type FetchFn } from '../http.ts';
import type { ClientDiagnostic, IndexerRelease, Protocol, TestResult } from '../types.ts';
import { child, children, parseXml, textOf, type XmlElement } from '../xml.ts';
import { isJackettAllUrl } from './jackett.ts';

export type IndexerKind = 'torznab' | 'newznab';
export type SearchType = 'search' | 'tvsearch' | 'movie' | 'music';
export type SearchParam = 'q' | 'tvdbid' | 'tmdbid' | 'imdbid' | 'season' | 'ep' | 'artist' | 'album' | (string & {});

export type IndexerErrorKind = 'auth' | 'rate-limit' | 'grab-limit' | 'param' | 'disabled' | 'html' | 'server' | 'unknown';

export class IndexerError extends Error {
  readonly code?: string;
  readonly kind: IndexerErrorKind;
  readonly retryAfterSeconds?: number;

  constructor(message: string, kind: IndexerErrorKind, code?: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'IndexerError';
    this.kind = kind;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface SearchMode {
  available: boolean;
  supportedParams: SearchParam[];
}

export interface IndexerCategory {
  id: number;
  name: string;
  subcategories: { id: number; name: string }[];
}

export interface IndexerCaps {
  server?: { title?: string; version?: string };
  modes: Record<SearchType, SearchMode>;
  categories: IndexerCategory[];
  limits?: { max?: number; default?: number };
}

export interface SearchQuery {
  type: SearchType;
  q?: string;
  tvdbId?: number;
  tmdbId?: number;
  imdbId?: string;
  season?: number;
  episode?: number;
  artist?: string;
  album?: string;
  categories?: number[];
  limit?: number;
  offset?: number;
}

export interface NewznabOptions {
  url: string;
  apiKey: string;
  kind: IndexerKind;
  /** Display name used in results; defaults to the host name. */
  name?: string;
  fetch?: FetchFn;
  /** Optional pre-loaded persistent capabilities cache (avoids redundant `t=caps` requests). */
  initialCaps?: IndexerCaps;
}

const CAPS_TAGS: Record<SearchType, string[]> = {
  search: ['search'],
  tvsearch: ['tv-search'],
  movie: ['movie-search'],
  music: ['music-search', 'audio-search'],
};

const AUTH_ERROR_CODES = new Set(['100', '101', '102']);
const RATE_LIMIT_CODES = new Set(['429', '500']);
const GRAB_LIMIT_CODES = new Set(['501']);
const PARAM_ERROR_CODES = new Set(['200', '201', '202', '203']);
const DISABLED_ERROR_CODES = new Set(['910']);
const AVAILABLE_TRUTHY = /^(yes|true|1)$/i;

function num(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** A size in bytes, or undefined: 0 or negative (Jackett writes 0 when a tracker's size won't parse) means unknown, so the next source gets a turn. */
function sizeOf(v: string | undefined): number | undefined {
  const n = num(v?.replace(/[,_\s]/g, ''));
  return n !== undefined && n > 0 ? n : undefined;
}

function normalizeImdb(v: string | undefined): string | undefined {
  const digits = v?.replace(/^tt/i, '').trim();
  return digits && /^\d+$/.test(digits) && Number(digits) > 0 ? `tt${digits.padStart(7, '0')}` : undefined;
}

function looksLikeHtml(body: string, contentType: string): boolean {
  if (/text\/html|application\/xhtml/i.test(contentType)) return true;
  const head = body.trimStart().slice(0, 200).toLowerCase();
  return head.startsWith('<!doctype html') || head.startsWith('<html');
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    return secs > 0 ? Math.min(secs, 86_400) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    return diffSec > 0 ? Math.min(diffSec, 86_400) : undefined;
  }
  return undefined;
}

function looksLikeCloudflare(body: string): boolean {
  return /just a moment|cf-challenge|challenge-platform|cf-browser-verification|cloudflare/i.test(body.slice(0, 4000));
}

export function parseCaps(xml: string): IndexerCaps {
  const root = parseXml(xml);
  throwIfError(root);
  if (root.name === 'html') {
    throw new IndexerError('Received an HTML page instead of indexer XML', 'html');
  }
  const serverEl = child(root, 'server');
  const server = serverEl && (serverEl.attrs.title || serverEl.attrs.version)
    ? { ...(serverEl.attrs.title ? { title: serverEl.attrs.title } : {}), ...(serverEl.attrs.version ? { version: serverEl.attrs.version } : {}) }
    : undefined;
  const searching = child(root, 'searching');
  const modes = {} as Record<SearchType, SearchMode>;
  for (const [type, tags] of Object.entries(CAPS_TAGS) as [SearchType, string[]][]) {
    const el = tags.map((t) => child(searching, t)).find((e) => e && AVAILABLE_TRUTHY.test((e.attrs.available ?? '').trim()));
    const params = (el?.attrs.supportedParams ?? '').split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
    modes[type] = { available: Boolean(el), supportedParams: el && params.length === 0 ? ['q'] : params };
  }
  const categories = children(child(root, 'categories'), 'category').map((c) => ({
    id: Number(c.attrs.id),
    name: c.attrs.name ?? '',
    subcategories: children(c, 'subcat').map((s) => ({ id: Number(s.attrs.id), name: s.attrs.name ?? '' })),
  }));
  const limitsEl = child(root, 'limits');
  const limits = limitsEl ? { max: num(limitsEl.attrs.max), default: num(limitsEl.attrs.default) } : undefined;
  return {
    ...(server ? { server } : {}),
    modes,
    categories,
    ...(limits ? { limits } : {}),
  };
}

function throwIfError(root: XmlElement): void {
  if (root.name !== 'error') return;
  const code = (root.attrs.code ?? '').trim();
  const desc = (root.attrs.description ?? '').trim();
  if (AUTH_ERROR_CODES.has(code)) {
    const msg = code === '101'
      ? (desc || 'Indexer account suspended')
      : code === '102' && desc && !/credentials|api key/i.test(desc)
        ? `API key rejected (${desc})`
        : 'API key rejected';
    throw new IndexerError(msg, 'auth', code);
  }
  if (RATE_LIMIT_CODES.has(code)) {
    throw new IndexerError(desc || 'Daily API request limit reached', 'rate-limit', code);
  }
  if (GRAB_LIMIT_CODES.has(code)) {
    throw new IndexerError(desc || 'Daily download/grab limit reached', 'grab-limit', code);
  }
  if (DISABLED_ERROR_CODES.has(code)) {
    throw new IndexerError(desc || 'Indexer API is currently disabled', 'disabled', code);
  }
  if (PARAM_ERROR_CODES.has(code)) {
    throw new IndexerError(desc || `Invalid search parameter (error ${code})`, 'param', code);
  }
  throw new IndexerError(desc || `Indexer error ${code}`.trim(), 'unknown', code || undefined);
}

export function parseReleases(xml: string, protocol: Protocol, indexer: string): IndexerRelease[] {
  const root = parseXml(xml);
  throwIfError(root);
  if (root.name !== 'rss') {
    throw new IndexerError(`Expected <rss> XML from indexer, got <${root.name}>`, 'server');
  }
  return children(child(root, 'channel'), 'item').flatMap((item) => {
    const r = parseItem(item, protocol, indexer);
    return r ? [r] : [];
  });
}

function parseItem(item: XmlElement, protocol: Protocol, indexer: string): IndexerRelease | undefined {
  const attrs = new Map<string, string[]>();
  for (const a of item.children) {
    if (!/^(torznab|newznab):attr$/.test(a.name) || !a.attrs.name) continue;
    const key = a.attrs.name.toLowerCase();
    attrs.set(key, [...(attrs.get(key) ?? []), a.attrs.value ?? '']);
  }
  const attr = (k: string): string | undefined => attrs.get(k)?.[0];
  const enclosures = children(item, 'enclosure');
  const wantedMime = protocol === 'torrent' ? 'application/x-bittorrent' : 'application/x-nzb';
  const enclosure = enclosures.find((e) => e.attrs.type?.toLowerCase().includes(wantedMime))
    ?? enclosures.find((e) => Boolean(e.attrs.url) && !/^(image|text|video|audio)\//i.test(e.attrs.type ?? ''));
  const title = textOf(item, 'title');
  const link = textOf(item, 'link');
  const guidEl = child(item, 'guid');
  const guidText = textOf(guidEl);
  const comments = textOf(item, 'comments');
  const magnetUrl = attr('magneturl');
  const linkLooksLikeInfoPage = Boolean(link && (link === comments || link === guidText));
  const downloadUrl = protocol === 'torrent'
    ? (enclosure?.attrs.url || (linkLooksLikeInfoPage ? (magnetUrl || link) : (link || magnetUrl)) || '')
    : (enclosure?.attrs.url || link || '');
  if (!title || !downloadUrl) return undefined;

  const infoUrl = comments || (guidEl?.attrs.isPermaLink !== 'false' && /^https?:/.test(guidText) ? guidText : undefined);
  const usenetDateRaw = attr('usenetdate');
  const pubRaw = textOf(item, 'pubDate');
  const usenetDate = usenetDateRaw ? new Date(usenetDateRaw) : undefined;
  const pubDate = pubRaw ? new Date(pubRaw) : undefined;
  const published = usenetDate && !Number.isNaN(usenetDate.getTime())
    ? usenetDate
    : pubDate && !Number.isNaN(pubDate.getTime())
      ? pubDate
      : undefined;
  const cats = (attrs.get('category') ?? children(item, 'category').map((c) => c.text)).map(Number).filter(Number.isFinite);
  const hash = attr('infohash')?.toLowerCase();
  const minRatio = num(attr('minimumratio'));
  const minSeedSec = num(attr('minimumseedtime'));
  const pwVal = attr('password')?.trim();

  const release: IndexerRelease = {
    guid: guidText || downloadUrl,
    title,
    downloadUrl,
    protocol,
    categories: [...new Set(cats)],
    indexer,
  };
  const optional: Partial<IndexerRelease> = {
    infoUrl: infoUrl || undefined,
    sizeBytes: sizeOf(attr('size')) ?? sizeOf(enclosure?.attrs.length) ?? sizeOf(textOf(item, 'size')),
    publishedAt: published,
    feedPubDate: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate : undefined,
    seeders: num(attr('seeders')),
    leechers: num(attr('leechers')),
    peers: num(attr('peers')),
    grabs: num(attr('grabs')),
    filesCount: num(attr('files')),
    infoHash: hash || undefined,
    imdbId: normalizeImdb(attr('imdbid') ?? attr('imdb')),
    tvdbId: num(attr('tvdbid')) || undefined,
    tmdbId: num(attr('tmdbid')) || undefined,
    tvmazeId: num(attr('tvmazeid')) || undefined,
    minimumRatio: minRatio !== undefined && minRatio > 0 ? minRatio : undefined,
    minimumSeedTimeMinutes: minSeedSec !== undefined && minSeedSec > 0 ? Math.ceil(minSeedSec / 60) : undefined,
    passwordProtected: pwVal === '1' || pwVal?.toLowerCase() === 'true' ? true : undefined,
    flags: flagsOf(attrs),
  };
  for (const [k, v] of Object.entries(optional)) if (v !== undefined) (release as unknown as Record<string, unknown>)[k] = v;
  return release;
}

const FLAG_TAGS = new Set(['freeleech', 'halfleech', 'doubleupload', 'internal', 'scene', 'golden', 'approved']);

/** Torznab download/upload factors (0 = freeleech, 0.5 = half, upload 2 = double) and flag tags, as flag names. */
export function flagsOf(attrs: Map<string, string[]>): string[] | undefined {
  const out = new Set<string>();
  const down = num(attrs.get('downloadvolumefactor')?.[0]);
  const up = num(attrs.get('uploadvolumefactor')?.[0]);
  if (down === 0) out.add('freeleech');
  else if (down !== undefined && down > 0 && down < 1) out.add('halfleech');
  if (up !== undefined && up >= 2) out.add('doubleupload');
  for (const tag of [...(attrs.get('tag') ?? []), ...(attrs.get('tags') ?? []).flatMap((t) => t.split(','))]) {
    const t = tag.trim().toLowerCase().replace(/[^a-z]/g, '');
    if (FLAG_TAGS.has(t)) out.add(t);
  }
  return out.size ? [...out] : undefined;
}

function episodeSuffix(season?: number, episode?: number): string {
  if (season === undefined) return '';
  const s = `S${String(season).padStart(2, '0')}`;
  return episode === undefined ? s : `${s}E${String(episode).padStart(2, '0')}`;
}

/** Normalizes a Torznab/Newznab URL, preserving path prefixes and extracting any embedded apikey without breaking query params. */
function normalizeIndexerEndpoint(rawUrl: string, apiKey: string): { endpointUrl: URL; apiKey: string } {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  const embeddedKey = parsed.searchParams.get('apikey')?.trim() || '';
  parsed.searchParams.delete('apikey');
  parsed.searchParams.delete('t');
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = /(\/api|\.php|\/torznab|\/newznab)$/i.test(cleanPath) ? cleanPath : `${cleanPath}/api`;
  return { endpointUrl: parsed, apiKey: apiKey.trim() || embeddedKey };
}

/** Torznab/Newznab indexer client. */
export class NewznabIndexer {
  readonly kind: IndexerKind;
  readonly protocol: Protocol;
  readonly name: string;
  readonly rawUrl: string;
  lastLatencyMs?: number;
  private readonly endpointUrl: URL;
  private readonly apiKey: string;
  private readonly fetchFn: FetchFn;
  private capsCache?: IndexerCaps;

  constructor(opts: NewznabOptions) {
    this.kind = opts.kind;
    this.protocol = opts.kind === 'torznab' ? 'torrent' : 'usenet';
    this.rawUrl = opts.url;
    const norm = normalizeIndexerEndpoint(opts.url, opts.apiKey ?? '');
    this.endpointUrl = norm.endpointUrl;
    this.apiKey = norm.apiKey;
    this.fetchFn = opts.fetch ?? fetch;
    this.name = opts.name ?? this.endpointUrl.hostname;
    this.capsCache = opts.initialCaps;
  }

  private async get(params: Record<string, string>): Promise<string> {
    const reqUrl = new URL(this.endpointUrl.toString());
    for (const [k, v] of Object.entries(params)) reqUrl.searchParams.set(k, v);
    if (this.apiKey) reqUrl.searchParams.set('apikey', this.apiKey);
    const started = performance.now();
    try {
      const res = await send(this.fetchFn, reqUrl.toString(), { headers: { accept: 'application/rss+xml, application/xml, text/xml' } });
      const contentType = res.headers.get('content-type') ?? '';
      const body = await res.text();
      if (res.status === 401 || res.status === 403) {
        if (looksLikeCloudflare(body)) {
          throw new IndexerError('Blocked by a Cloudflare challenge — configure FlareSolverr for this indexer', 'html', String(res.status));
        }
        if (body.trimStart().startsWith('<') && !looksLikeHtml(body, contentType)) {
          let parsed: ReturnType<typeof parseXml> | undefined;
          try { parsed = parseXml(body); } catch { parsed = undefined; }
          if (parsed) throwIfError(parsed);
        }
        throw new IndexerError('API key rejected', 'auth', String(res.status));
      }
      if (res.status === 429) {
        const retryAfter = parseRetryAfterSeconds(res.headers.get('retry-after'));
        throw new IndexerError('Rate limit reached (HTTP 429)', 'rate-limit', '429', retryAfter);
      }
      if (!res.ok) {
        const retryAfter = res.status === 503 ? parseRetryAfterSeconds(res.headers.get('retry-after')) : undefined;
        // Many indexers still return a Newznab <error> body with a non-2xx status.
        if (body.trimStart().startsWith('<') && !looksLikeHtml(body, contentType)) {
          let parsed: ReturnType<typeof parseXml> | undefined;
          try { parsed = parseXml(body); } catch { parsed = undefined; }
          if (parsed) throwIfError(parsed);
        }
        if (looksLikeCloudflare(body)) {
          throw new IndexerError('Blocked by a Cloudflare challenge — configure FlareSolverr for this indexer', 'html', String(res.status));
        }
        throw new IndexerError(`Indexer returned HTTP ${res.status}`, 'server', String(res.status), retryAfter);
      }
      if (looksLikeHtml(body, contentType)) {
        if (looksLikeCloudflare(body)) {
          throw new IndexerError('Received a Cloudflare challenge page instead of XML — configure FlareSolverr for this indexer', 'html');
        }
        throw new IndexerError('Received an HTML page instead of XML — check the indexer URL, reverse-proxy auth, or API path', 'html');
      }
      return body;
    } finally {
      this.lastLatencyMs = Math.round(performance.now() - started);
    }
  }

  async caps(refresh = false): Promise<IndexerCaps> {
    if (!this.capsCache || refresh) this.capsCache = parseCaps(await this.get({ t: 'caps' }));
    return this.capsCache;
  }

  /**
   * 2-step indexer test: validates `<caps>` AND performs a lightweight authenticated search probe
   * (because many Torznab/Newznab servers return `<caps>` publicly without validating the API key).
   */
  async test(): Promise<TestResult> {
    try {
      const caps = await this.caps(true);
      const warnings: ClientDiagnostic[] = [];

      if (isJackettAllUrl(this.rawUrl)) {
        warnings.push({
          code: 'jackett-all-endpoint',
          severity: 'warning',
          title: 'Using Jackett’s /all aggregate endpoint is not recommended',
          detail: 'The Jackett /all feed combines every tracker into one endpoint, so one slow or failing tracker stalls all searches and prevents per-indexer Hit-and-Run rules, categories, and failure cooldowns.',
          suggestion: 'Use “Bring them in from Jackett” to import each configured Jackett tracker individually.',
        });
      }

      const availableModes = (['search', 'tvsearch', 'movie', 'music'] as const).filter((m) => caps.modes[m].available);
      if (availableModes.length === 0) {
        return { ok: false, error: 'Indexer capabilities report no supported search modes' };
      }
      if (caps.categories.length === 0) {
        warnings.push({
          code: 'indexer-no-categories',
          severity: 'warning',
          title: 'Indexer reported no categories',
          detail: 'This indexer returned an empty category list in its capabilities, which may limit movie/TV/music filtering.',
        });
      }

      // Step 2: Authenticated lightweight probe so invalid API keys are caught even when `t=caps` is public.
      const probeMode = availableModes[0]!;
      const probe = async (extra: Record<string, string> = {}) => {
        const xml = await this.get({ t: probeMode, limit: '1', ...extra });
        parseReleases(xml, this.protocol, this.name);
      };
      try {
        await probe();
      } catch (err) {
        if (err instanceof IndexerError && err.kind === 'param') {
          // Strict indexers require a query parameter (`q`) on search probes.
          await probe({ q: 'test' }).catch((retryErr) => {
            if (retryErr instanceof IndexerError && (retryErr.kind === 'rate-limit' || retryErr.kind === 'grab-limit')) {
              warnings.push({
                code: 'indexer-rate-limited',
                severity: 'warning',
                title: 'Indexer is currently rate-limited',
                detail: retryErr.message,
              });
              return;
            }
            throw retryErr;
          });
        } else if (err instanceof IndexerError && (err.kind === 'rate-limit' || err.kind === 'grab-limit')) {
          warnings.push({
            code: 'indexer-rate-limited',
            severity: 'warning',
            title: 'Indexer is currently rate-limited',
            detail: err.message,
          });
        } else {
          throw err;
        }
      }

      const version = [caps.server?.title, caps.server?.version].filter(Boolean).join(' ') || undefined;
      return {
        ok: true,
        ...(version ? { version } : {}),
        ...(warnings.length ? { warnings } : {}),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Builds request params, sending the single highest-priority supported ID (or text query when `forceText` is set). */
  buildSearchParams(query: SearchQuery, caps: IndexerCaps, opts: { forceText?: boolean } = {}): Record<string, string> {
    let mode = caps.modes[query.type];
    let t: string = query.type;
    if (!mode.available) {
      t = 'search';
      mode = caps.modes.search;
    }
    const supports = (p: string): boolean => mode.supportedParams.includes(p);
    const params: Record<string, string> = { t, extended: '1' };
    // Newznab expects bare digits for imdbid (`0133093`); Torznab convention includes `tt` (`tt0133093`).
    const imdbDigits = query.imdbId?.replace(/^tt/i, '').trim();
    const formattedImdb = imdbDigits
      ? (this.kind === 'torznab' ? `tt${imdbDigits.padStart(7, '0')}` : imdbDigits)
      : undefined;
    // Send ONLY the single highest-priority supported external ID so strict trackers do not AND-reject mismatched IDs.
    const ids: [string, string | number | undefined][] = query.type === 'movie'
      ? [
          ['tmdbid', query.tmdbId],
          ['imdbid', formattedImdb],
        ]
      : [
          ['tvdbid', query.tvdbId],
          ['tmdbid', query.tmdbId],
          ['imdbid', formattedImdb],
        ];
    let usedId = false;
    if (!opts.forceText) {
      for (const [key, value] of ids) {
        if (value !== undefined && value !== '' && supports(key)) {
          params[key] = String(value);
          usedId = true;
          break;
        }
      }
    }
    let q = query.q ?? '';
    if (supports('season') && query.season !== undefined) {
      params.season = String(query.season);
      if (supports('ep') && query.episode !== undefined) params.ep = String(query.episode);
    } else if (q && query.season !== undefined) {
      q = `${q} ${episodeSuffix(query.season, query.episode)}`;
    }
    let usedMusicParams = false;
    for (const key of ['artist', 'album'] as const) {
      const value = query[key];
      if (!value) continue;
      if (supports(key)) {
        params[key] = value;
        usedMusicParams = true;
      } else if (!q.includes(value)) q = `${q} ${value}`.trim();
    }
    let remainingQ = q;
    if (usedMusicParams && remainingQ) {
      for (const val of [params.artist, params.album]) {
        if (!val) continue;
        const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        remainingQ = remainingQ.replace(new RegExp(escaped, 'i'), ' ');
      }
      remainingQ = remainingQ.replace(/[\s\-–—]+/g, ' ').trim();
    }
    const qCoveredByMusicParams = usedMusicParams && (!query.artist || Boolean(params.artist)) && (!query.album || Boolean(params.album)) && remainingQ === '';
    if (!usedId && !qCoveredByMusicParams && q) params.q = q;
    if (query.type !== 'search' && !usedId && !q && !params.artist && !params.album) {
      throw new Error("This indexer can't search by ID; a title is needed");
    }
    if (query.categories?.length) params.cat = query.categories.join(',');
    if (query.limit !== undefined) {
      const capped = caps.limits?.max && caps.limits.max > 0 ? Math.min(query.limit, caps.limits.max) : query.limit;
      params.limit = String(capped);
    }
    if (query.offset !== undefined) params.offset = String(query.offset);
    return params;
  }

  async search(query: SearchQuery): Promise<IndexerRelease[]> {
    const caps = await this.caps();
    const params = this.buildSearchParams(query, caps);
    const usedId = Boolean(params.tvdbid || params.tmdbid || params.imdbid);
    let primary: IndexerRelease[];
    let primaryErr: unknown;
    try {
      primary = parseReleases(await this.get(params), this.protocol, this.name);
    } catch (err) {
      if (err instanceof IndexerError && err.kind === 'param' && usedId && query.q?.trim()) {
        primary = [];
        primaryErr = err;
      } else {
        throw err;
      }
    }
    // Sonarr/Radarr parity: when an ID-based search returns 0 results (or a param error), fall back to a text query if a title was provided.
    if (primary.length === 0 && usedId && query.q?.trim()) {
      const textParams = this.buildSearchParams(query, caps, { forceText: true });
      if (textParams.q) {
        try {
          return parseReleases(await this.get(textParams), this.protocol, this.name);
        } catch (err) {
          if (primaryErr !== undefined) throw err;
          if (err instanceof IndexerError && (err.kind === 'rate-limit' || err.kind === 'grab-limit' || err.kind === 'auth' || err.kind === 'disabled')) {
            throw err;
          }
          return primary;
        }
      }
    }
    if (primaryErr !== undefined) throw primaryErr;
    return primary;
  }

  /** Latest releases (RSS feed), optionally filtered by category and paginated via offset. */
  async rss(opts: { categories?: number[]; limit?: number; offset?: number } = {}): Promise<IndexerRelease[]> {
    const params: Record<string, string> = { t: 'search', extended: '1' };
    if (opts.categories?.length) params.cat = opts.categories.join(',');
    if (opts.limit !== undefined) params.limit = String(opts.limit);
    if (opts.offset !== undefined && opts.offset > 0) params.offset = String(opts.offset);
    return parseReleases(await this.get(params), this.protocol, this.name);
  }
}
