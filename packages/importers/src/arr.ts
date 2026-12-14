import type { ImportPlan, PlanAlias, PlanFile, PlanIndexer, PlanProfile, PlanWork, SourceApp } from './types.ts';
import { emptyPlan } from './types.ts';

export type Fetch = typeof fetch;
export type ArrOptions = {
  url: string;
  apiKey: string;
  fetch?: Fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
};

export type ArrProbeDownloadClient = {
  name: string;
  implementation: string;
  url?: string;
  host?: string;
  port?: number;
  category?: string;
  enabled: boolean;
  masked: boolean;
};

export type ArrProbeResult = {
  app: 'sonarr' | 'radarr' | 'lidarr';
  version: string;
  instanceName?: string;
  counts: Record<string, number>;
  rootFolders: { path: string; freeSpace?: number }[];
  remotePathMappings: { host: string; remotePath: string; localPath: string }[];
  downloadClients: ArrProbeDownloadClient[];
  maskedSecrets: number;
  providers: { name: string; implementation: string; kind: 'indexer' | 'downloadClient' }[];
  warnings: string[];
};

export type StreamControl = 'pause' | 'cancel' | false;

export type StreamCallbacks = {
  batchSize?: number;
  startIndex?: number;
  /** Deterministic resume cursor: skips items with source `id <= afterSourceId`. */
  afterSourceId?: number;
  onSettings?: (info: {
    plan: ImportPlan;
    totalItems: number;
    totalFilesEstimate: number;
    exclusions: PlanAlias[][];
  }) => Promise<void> | void;
  onBatch: (batch: {
    works: PlanWork[];
    processedItems: number;
    totalItems: number;
    lastSourceId?: number;
    lastTitle?: string;
    warnings?: string[];
  }) => Promise<void> | void;
  shouldStop?: () => Promise<StreamControl> | StreamControl;
};

export type StreamResult = {
  stopped: StreamControl;
  processedItems: number;
  totalItems: number;
  lastSourceId?: number;
  plan: ImportPlan;
};

export const MASK = '********';

export class ArrError extends Error {
  readonly status: number;
  constructor(status: number, path: string) {
    const hint = status === 401 ? ' Check the API key.' : '';
    super(`Request to ${path} failed with HTTP ${status}.${hint}`);
    this.status = status;
  }
}

type Paged<T> = { page: number; pageSize: number; totalRecords: number; records: T[] };

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function retryAfterMs(res: Response, fallbackMs: number): number {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return fallbackMs;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(10_000, Math.round(secs * 1000));
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.min(10_000, Math.max(0, at - Date.now()));
  return fallbackMs;
}

/** Minimal *arr API client. The key goes in the X-Api-Key header, never in URLs or errors. */
export function arrClient(opts: ArrOptions, version: 'v1' | 'v3') {
  const fetchImpl = opts.fetch ?? fetch;
  const base = `${opts.url.replace(/\/+$/, '')}/api/${version}/`;
  const defaultTimeout = opts.timeoutMs ?? 30_000;
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? 500);

  async function get<T>(path: string, callOpts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    const cancelSignals = [opts.signal, callOpts?.signal].filter((s): s is AbortSignal => Boolean(s));
    const cancelSignal = cancelSignals.length === 0 ? undefined : cancelSignals.length === 1 ? cancelSignals[0] : AbortSignal.any(cancelSignals);

    for (let attempt = 0; ; attempt++) {
      if (cancelSignal?.aborted) throw cancelSignal.reason ?? new DOMException('Aborted', 'AbortError');
      const timeoutSignal = AbortSignal.timeout(callOpts?.timeoutMs ?? defaultTimeout);
      const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
      try {
        const res = await fetchImpl(base + path, {
          headers: { 'X-Api-Key': opts.apiKey, accept: 'application/json' },
          signal,
        });
        if (!res.ok) {
          if (RETRYABLE_STATUS.has(res.status) && attempt < maxRetries && !cancelSignal?.aborted) {
            const delay = retryAfterMs(res, retryDelayMs * 2 ** attempt);
            await res.body?.cancel().catch(() => undefined);
            await sleepAbortable(delay, cancelSignal);
            continue;
          }
          throw new ArrError(res.status, path);
        }
        return (await res.json()) as T;
      } catch (err) {
        if (err instanceof ArrError || cancelSignal?.aborted || attempt >= maxRetries) throw err;
        await sleepAbortable(retryDelayMs * 2 ** attempt, cancelSignal);
      }
    }
  }

  /** GET that returns `null` on HTTP 404 so per-item lookups can warn and continue instead of aborting long imports. */
  async function getOrNull<T>(path: string, callOpts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T | null> {
    try {
      return await get<T>(path, callOpts);
    } catch (e) {
      if (e instanceof ArrError && e.status === 404) return null;
      throw e;
    }
  }

  /** GET that returns `fallback` on 404, for endpoints that older versions lack. */
  async function optional<T>(path: string, fallback: T, callOpts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    const res = await getOrNull<T>(path, callOpts);
    return res === null ? fallback : res;
  }

  /** Reads every page of a `/paged` endpoint; falls back to the unpaged path on versions without it. */
  async function all<T>(path: string, pageSize = 250): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; ; page++) {
      let res: Paged<T>;
      try {
        res = await get<Paged<T>>(`${path}/paged?page=${page}&pageSize=${pageSize}`);
      } catch (e) {
        if (page === 1 && e instanceof ArrError && e.status === 404) return get<T[]>(path);
        throw e;
      }
      out.push(...res.records);
      if (res.records.length === 0 || out.length >= res.totalRecords) return out;
    }
  }

  return { get, getOrNull, optional, all };
}

export type ArrClient = ReturnType<typeof arrClient>;

/**
 * Runs `fn` over items with at most `limit` in flight, preserving order.
 * On first failure, stops assigning new items, aborts the batch signal, and waits for all workers to settle before rejecting.
 */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, signal: AbortSignal) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  const batchCtrl = new AbortController();
  let next = 0;
  let firstError: unknown;
  let failed = false;

  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!, batchCtrl.signal);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          batchCtrl.abort();
        }
        return;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw firstError;
  return out;
}

// ---- shared response shapes (only the fields we read) ----

export type ArrStatus = { appName?: string; instanceName?: string; version: string };
export type ArrTag = { id: number; label: string };
export type ArrRootFolder = { path: string; freeSpace?: number };
export type ArrProfile = { id: number; name: string };
export type ArrField = { name: string; value?: unknown; privacy?: string };
export type ArrProvider = {
  id: number;
  name: string;
  implementation: string;
  protocol?: string;
  enable?: boolean;
  enableRss?: boolean;
  enableAutomaticSearch?: boolean;
  enableInteractiveSearch?: boolean;
  priority?: number;
  fields?: ArrField[];
  tags?: number[];
};
export type ArrFile = {
  path?: string;
  relativePath?: string;
  size: number;
  quality?: { quality?: { name?: string } };
  releaseGroup?: string;
  sceneName?: string;
  dateAdded?: string;
};

export const PROVIDER_LABEL = { indexers: 'Indexer', downloadClients: 'Download client' } as const;

export function maskedFields(p: PlanIndexer): string[] {
  return Object.entries(p.settings)
    .filter(([, v]) => typeof v === 'object' && v !== null && (v as { masked?: unknown }).masked === true)
    .map(([k]) => k);
}

/** One warning per indexer/client that still has hidden secrets. */
export function maskedWarnings(plan: ImportPlan): string[] {
  const out: string[] = [];
  for (const key of ['indexers', 'downloadClients'] as const) {
    for (const p of plan[key]) {
      const fields = maskedFields(p);
      if (fields.length)
        out.push(
          `${PROVIDER_LABEL[key]} "${p.name}": ${fields.join(', ')} hidden by ${plan.source.app}. Re-enter after import, or provide a backup or database export so they can be filled in.`,
        );
    }
  }
  return out;
}

function mapProvider(p: ArrProvider, tagLabels: Map<number, string>): PlanIndexer {
  const settings: Record<string, unknown> = {};
  for (const f of p.fields ?? []) settings[f.name] = f.value === MASK ? { masked: true } : f.value;
  return {
    sourceId: p.id,
    name: p.name,
    implementation: p.implementation,
    protocol: p.protocol,
    enabled: Boolean(p.enable ?? (p.enableRss || p.enableAutomaticSearch || p.enableInteractiveSearch)),
    priority: p.priority,
    settings,
    tags: labels(p.tags, tagLabels),
  };
}

export function labels(ids: number[] | undefined, tagLabels: Map<number, string>): string[] {
  return (ids ?? []).map((id) => tagLabels.get(id) ?? String(id));
}

export function mapFile(f: ArrFile, parentPath?: string): PlanFile {
  const path = f.path ?? (parentPath && f.relativePath ? `${parentPath.replace(/[\\/]+$/, '')}/${f.relativePath}` : f.relativePath ?? '');
  return { path, size: f.size, quality: f.quality?.quality?.name, releaseGroup: f.releaseGroup || undefined, sceneName: f.sceneName || undefined, addedAt: f.dateAdded || undefined };
}

export const alias = (provider: string, namespace: string, value: unknown): PlanAlias[] =>
  value === undefined || value === null || value === '' || value === 0 ? [] : [{ provider, namespace, value: String(value) }];

export const yearOf = (date?: string): number | undefined => (date ? Number(date.slice(0, 4)) || undefined : undefined);

/**
 * Reads the settings every *arr app shares (status, tags, folders, profiles, indexers, clients) into a fresh plan.
 * Throws if the URL points at a different app than expected.
 */
export async function readCommon(api: ArrClient, app: SourceApp, url: string, extraProfiles: { metadata?: boolean } = {}) {
  const status = await api.get<ArrStatus>('system/status');
  if (status.appName && status.appName.toLowerCase() !== app) {
    throw new Error(`Expected ${app} at this address but found ${status.appName}.`);
  }
  const [tags, rootFolders, qualityProfiles, customFormats, indexers, downloadClients, remotePathMappings, metadataProfiles] = await Promise.all([
    api.get<ArrTag[]>('tag'),
    api.get<ArrRootFolder[]>('rootfolder'),
    api.get<ArrProfile[]>('qualityprofile'),
    api.optional<ArrProfile[]>('customformat', []),
    api.get<ArrProvider[]>('indexer'),
    api.get<ArrProvider[]>('downloadclient'),
    api.optional<{ host?: string; remotePath?: string; localPath?: string }[]>('remotepathmapping', []),
    extraProfiles.metadata ? api.get<ArrProfile[]>('metadataprofile') : Promise.resolve(undefined),
  ]);
  const tagLabels = new Map(tags.map((t) => [t.id, t.label]));
  const profile = (p: ArrProfile): PlanProfile => ({ sourceId: p.id, name: p.name, raw: p });
  const plan = emptyPlan({ app, version: status.version, url });
  plan.tags = tags.map((t) => ({ sourceId: t.id, label: t.label }));
  plan.rootFolders = rootFolders.map((r) => ({ path: r.path, freeSpace: r.freeSpace }));
  plan.qualityProfiles = qualityProfiles.map(profile);
  plan.customFormats = customFormats.map(profile);
  if (metadataProfiles) plan.metadataProfiles = metadataProfiles.map(profile);
  plan.indexers = indexers.map((p) => mapProvider(p, tagLabels));
  plan.downloadClients = downloadClients.map((p) => mapProvider(p, tagLabels));
  const mappings = remotePathMappings
    .filter((m): m is { host: string; remotePath: string; localPath: string } => Boolean(m.remotePath && m.localPath))
    .map((m) => ({ host: m.host ?? '', remotePath: m.remotePath, localPath: m.localPath }));
  if (mappings.length) plan.remotePathMappings = mappings;
  plan.warnings.push(...maskedWarnings(plan));
  return { plan, tagLabels, status };
}

/** Shared summary builder for fast *arr connection probes (no per-series/per-artist file queries). */
export function buildArrProbe(
  app: 'sonarr' | 'radarr' | 'lidarr',
  plan: ImportPlan,
  status: ArrStatus,
  mediaCounts: Record<string, number>,
): ArrProbeResult {
  const counts: Record<string, number> = {};
  const add = (k: string, n: number | undefined) => {
    if (n && n > 0) counts[k] = n;
  };
  for (const [k, v] of Object.entries(mediaCounts)) add(k, v);
  add('rootFolders', plan.rootFolders.length);
  add('indexers', plan.indexers.length);
  add('downloadClients', plan.downloadClients.length);
  add('qualityProfiles', plan.qualityProfiles.length);
  add('customFormats', plan.customFormats.length);
  add('metadataProfiles', plan.metadataProfiles?.length);
  add('tags', plan.tags.length);

  const maskedSecrets = [...plan.indexers, ...plan.downloadClients].filter((p) => maskedFields(p).length).length;
  const providers: ArrProbeResult['providers'] = [
    ...plan.indexers.map((p) => ({ name: p.name, implementation: p.implementation, kind: 'indexer' as const })),
    ...plan.downloadClients.map((p) => ({ name: p.name, implementation: p.implementation, kind: 'downloadClient' as const })),
  ];
  const downloadClients: ArrProbeDownloadClient[] = plan.downloadClients.map((p) => {
    const s = p.settings as Record<string, unknown>;
    const host = typeof s.host === 'string' && s.host.trim() ? s.host.trim() : undefined;
    const port = typeof s.port === 'number' && Number.isFinite(s.port)
      ? s.port
      : typeof s.port === 'string' && /^\d+$/.test(s.port.trim())
        ? Number(s.port.trim())
        : undefined;
    const urlBase = typeof s.urlBase === 'string' && s.urlBase.trim() ? `/${s.urlBase.trim().replace(/^\/+|\/+$/g, '')}` : '';
    const url = host ? `${s.useSsl ? 'https' : 'http'}://${host}${port ? `:${port}` : ''}${urlBase}` : undefined;
    const catRaw = s.tvCategory ?? s.movieCategory ?? s.musicCategory ?? s.category;
    const category = typeof catRaw === 'string' && catRaw.trim() ? catRaw.trim() : undefined;
    return {
      name: p.name,
      implementation: p.implementation,
      ...(url ? { url } : {}),
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(category ? { category } : {}),
      enabled: p.enabled,
      masked: maskedFields(p).length > 0,
    };
  });
  return {
    app,
    version: status.version,
    ...(status.instanceName ? { instanceName: status.instanceName } : {}),
    counts,
    rootFolders: plan.rootFolders.map((r) => ({ path: r.path, ...(r.freeSpace !== undefined ? { freeSpace: r.freeSpace } : {}) })),
    remotePathMappings: (plan.remotePathMappings ?? []).map((m) => ({ host: m.host, remotePath: m.remotePath, localPath: m.localPath })),
    downloadClients,
    maskedSecrets,
    providers,
    warnings: plan.warnings,
  };
}

export type ArrImage = { coverType?: string; remoteUrl?: string; url?: string };

const SAFE_ARTWORK_HOSTS = new Set([
  'image.tmdb.org',
  'artworks.thetvdb.com',
  'thetvdb.com',
  'www.thetvdb.com',
  'coverartarchive.org',
  'assets.fanart.tv',
  'upload.wikimedia.org',
  'thumb.wikimedia.org',
  's4.anilist.co',
]);

function normalizeArrImageUrl(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    if (u.hostname === 'image.tmdb.org') {
      const m = /^\/t\/p\/[^/]+(\/[^?#]+)$/.exec(u.pathname);
      if (m) return m[1]!;
    }
    if (SAFE_ARTWORK_HOSTS.has(u.hostname.toLowerCase())) {
      return u.protocol === 'http:' ? `https://${u.host}${u.pathname}${u.search}` : u.href;
    }
  } catch {
    // Ignore relative /MediaCover/... or malformed URLs that won't work after migration.
  }
  return undefined;
}

/** Extracts normalized poster & backdrop URLs/paths from Radarr, Sonarr, or Lidarr `images` arrays. */
export function extractArrArtwork(images?: ArrImage[]): { posterPath?: string; backdropPath?: string } {
  if (!Array.isArray(images) || !images.length) return {};
  let posterPath: string | undefined;
  let backdropPath: string | undefined;
  for (const im of images) {
    const type = (im.coverType ?? '').toLowerCase();
    const url = normalizeArrImageUrl(im.remoteUrl) ?? normalizeArrImageUrl(im.url);
    if (!url) continue;
    if (!posterPath && (type === 'poster' || type === 'cover')) posterPath = url;
    else if (!backdropPath && (type === 'fanart' || type === 'backdrop')) backdropPath = url;
  }
  return {
    ...(posterPath ? { posterPath } : {}),
    ...(backdropPath ? { backdropPath } : {}),
  };
}

export type ArrRatingEntry = { value?: number; votes?: number };
export type ArrRatings = {
  value?: number;
  votes?: number;
  tmdb?: ArrRatingEntry;
  imdb?: ArrRatingEntry;
  rottenTomatoes?: ArrRatingEntry;
  metacritic?: ArrRatingEntry;
};

/** Extracts normalized TMDB/IMDb/RT/Metacritic ratings, US age certification, and genres from Radarr/Sonarr items. */
export function extractArrRatings(input: {
  ratings?: ArrRatings;
  certification?: string;
  genres?: string[];
}): {
  rating?: number;
  certification?: string;
  scores?: { imdb?: number; rottenTomatoes?: number; metacritic?: number };
  genres?: string[];
} {
  const num = (v?: number, min = 0.1, max = 100) =>
    typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;
  const r = input.ratings;
  const tmdbVal = num(r?.tmdb?.value, 0.1, 10) ?? num(r?.value, 0.1, 10);
  const imdbVal = num(r?.imdb?.value, 0.1, 10);
  const rtVal = num(r?.rottenTomatoes?.value, 0, 100);
  const mcVal = num(r?.metacritic?.value, 0, 100);
  const rating = tmdbVal !== undefined
    ? Math.round(tmdbVal * 10) / 10
    : imdbVal !== undefined
      ? Math.round(imdbVal * 10) / 10
      : undefined;
  const scores: { imdb?: number; rottenTomatoes?: number; metacritic?: number } = {};
  if (imdbVal !== undefined) scores.imdb = Math.round(imdbVal * 10) / 10;
  if (rtVal !== undefined) scores.rottenTomatoes = Math.round(rtVal);
  if (mcVal !== undefined) scores.metacritic = Math.round(mcVal);
  const certification = typeof input.certification === 'string' && input.certification.trim() ? input.certification.trim() : undefined;
  const genres = Array.isArray(input.genres)
    ? [...new Set(input.genres.filter((g): g is string => typeof g === 'string' && g.trim().length > 0).map((g) => g.trim()))]
    : undefined;
  return {
    ...(rating !== undefined ? { rating } : {}),
    ...(certification ? { certification } : {}),
    ...(Object.keys(scores).length ? { scores } : {}),
    ...(genres?.length ? { genres } : {}),
  };
}
