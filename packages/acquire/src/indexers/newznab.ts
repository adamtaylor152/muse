import { send, type FetchFn } from '../http.ts';
import type { IndexerRelease, Protocol } from '../types.ts';
import { child, children, parseXml, textOf, type XmlElement } from '../xml.ts';

export type IndexerKind = 'torznab' | 'newznab';
export type SearchType = 'search' | 'tvsearch' | 'movie' | 'music';
export type SearchParam = 'q' | 'tvdbid' | 'tmdbid' | 'imdbid' | 'season' | 'ep' | 'artist' | 'album' | (string & {});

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
}

const CAPS_TAGS: Record<SearchType, string[]> = {
  search: ['search'],
  tvsearch: ['tv-search'],
  movie: ['movie-search'],
  music: ['music-search', 'audio-search'],
};

const AUTH_ERROR_CODES = new Set(['100', '101', '102']);

function num(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeImdb(v: string | undefined): string | undefined {
  const digits = v?.replace(/^tt/i, '').trim();
  return digits && /^\d+$/.test(digits) && Number(digits) > 0 ? `tt${digits.padStart(7, '0')}` : undefined;
}

export function parseCaps(xml: string): IndexerCaps {
  const root = parseXml(xml);
  throwIfError(root);
  const searching = child(root, 'searching');
  const modes = {} as Record<SearchType, SearchMode>;
  for (const [type, tags] of Object.entries(CAPS_TAGS) as [SearchType, string[]][]) {
    const el = tags.map((t) => child(searching, t)).find((e) => e && e.attrs.available === 'yes');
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
  return limits ? { modes, categories, limits } : { modes, categories };
}

function throwIfError(root: XmlElement): void {
  if (root.name !== 'error') return;
  const code = root.attrs.code ?? '';
  if (AUTH_ERROR_CODES.has(code)) throw new Error('API key rejected');
  throw new Error(root.attrs.description || `Indexer error ${code}`.trim());
}

export function parseReleases(xml: string, protocol: Protocol, indexer: string): IndexerRelease[] {
  const root = parseXml(xml);
  throwIfError(root);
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
  const enclosure = child(item, 'enclosure');
  const title = textOf(item, 'title');
  const link = textOf(item, 'link');
  const downloadUrl = enclosure?.attrs.url || link || attr('magneturl') || '';
  if (!title || !downloadUrl) return undefined;

  const guidEl = child(item, 'guid');
  const guidText = textOf(guidEl);
  const comments = textOf(item, 'comments');
  const infoUrl = comments || (guidEl?.attrs.isPermaLink !== 'false' && /^https?:/.test(guidText) ? guidText : undefined);
  const pub = textOf(item, 'pubDate');
  const published = pub ? new Date(pub) : undefined;
  const cats = (attrs.get('category') ?? children(item, 'category').map((c) => c.text)).map(Number).filter(Number.isFinite);
  const hash = attr('infohash')?.toLowerCase();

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
    sizeBytes: num(attr('size')) ?? num(enclosure?.attrs.length) ?? num(textOf(item, 'size')),
    publishedAt: published && !Number.isNaN(published.getTime()) ? published : undefined,
    seeders: num(attr('seeders')),
    peers: num(attr('peers')),
    grabs: num(attr('grabs')),
    infoHash: hash || undefined,
    imdbId: normalizeImdb(attr('imdbid') ?? attr('imdb')),
    tvdbId: num(attr('tvdbid')) || undefined,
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

/** Torznab/Newznab indexer client. */
export class NewznabIndexer {
  readonly kind: IndexerKind;
  readonly protocol: Protocol;
  readonly name: string;
  lastLatencyMs?: number;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly fetchFn: FetchFn;
  private capsCache?: IndexerCaps;

  constructor(opts: NewznabOptions) {
    this.kind = opts.kind;
    this.protocol = opts.kind === 'torznab' ? 'torrent' : 'usenet';
    const base = opts.url.replace(/\/+$/, '');
    this.endpoint = /\/api$/.test(base) ? base : `${base}/api`;
    this.apiKey = opts.apiKey;
    this.fetchFn = opts.fetch ?? fetch;
    this.name = opts.name ?? (URL.canParse(base) ? new URL(base).hostname : base);
  }

  private async get(params: Record<string, string>): Promise<string> {
    const qs = new URLSearchParams({ ...params, apikey: this.apiKey });
    const started = performance.now();
    try {
      const res = await send(this.fetchFn, `${this.endpoint}?${qs}`, { headers: { accept: 'application/rss+xml, application/xml, text/xml' } });
      const body = await res.text();
      if (res.status === 401 || res.status === 403) throw new Error('API key rejected');
      if (!res.ok) {
        // Many indexers still return a Newznab <error> body with a non-2xx status.
        if (body.trimStart().startsWith('<')) throwIfError(parseXml(body));
        throw new Error(`Indexer returned HTTP ${res.status}`);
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

  /** Builds request params, sending only ID params the caps support and falling back to a text query. */
  buildSearchParams(query: SearchQuery, caps: IndexerCaps): Record<string, string> {
    let mode = caps.modes[query.type];
    let t: string = query.type;
    if (!mode.available) {
      t = 'search';
      mode = caps.modes.search;
    }
    const supports = (p: string): boolean => mode.supportedParams.includes(p);
    const params: Record<string, string> = { t, extended: '1' };
    const ids: [string, string | number | undefined][] = [
      ['tvdbid', query.tvdbId],
      ['tmdbid', query.tmdbId],
      ['imdbid', query.imdbId?.replace(/^tt/i, '')],
    ];
    let usedId = false;
    for (const [key, value] of ids) {
      if (value !== undefined && value !== '' && supports(key)) {
        params[key] = String(value);
        usedId = true;
      }
    }
    let q = query.q ?? '';
    if (supports('season') && query.season !== undefined) {
      params.season = String(query.season);
      if (supports('ep') && query.episode !== undefined) params.ep = String(query.episode);
    } else if (q && query.season !== undefined) {
      q = `${q} ${episodeSuffix(query.season, query.episode)}`;
    }
    for (const key of ['artist', 'album'] as const) {
      const value = query[key];
      if (!value) continue;
      if (supports(key)) params[key] = value;
      else if (!q.includes(value)) q = `${q} ${value}`.trim();
    }
    if (!usedId && q) params.q = q;
    if (query.type !== 'search' && !usedId && !q && !params.artist && !params.album) {
      throw new Error("This indexer can't search by ID; a title is needed");
    }
    if (query.categories?.length) params.cat = query.categories.join(',');
    if (query.limit !== undefined) params.limit = String(query.limit);
    if (query.offset !== undefined) params.offset = String(query.offset);
    return params;
  }

  async search(query: SearchQuery): Promise<IndexerRelease[]> {
    const params = this.buildSearchParams(query, await this.caps());
    return parseReleases(await this.get(params), this.protocol, this.name);
  }

  /** Latest releases (RSS feed), optionally filtered by category. */
  async rss(opts: { categories?: number[]; limit?: number } = {}): Promise<IndexerRelease[]> {
    const params: Record<string, string> = { t: 'search', extended: '1' };
    if (opts.categories?.length) params.cat = opts.categories.join(',');
    if (opts.limit !== undefined) params.limit = String(opts.limit);
    return parseReleases(await this.get(params), this.protocol, this.name);
  }
}
