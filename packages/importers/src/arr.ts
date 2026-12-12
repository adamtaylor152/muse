import type { ImportPlan, PlanAlias, PlanFile, PlanIndexer, PlanProfile, SourceApp } from './types.ts';
import { emptyPlan } from './types.ts';

export type Fetch = typeof fetch;
export type ArrOptions = { url: string; apiKey: string; fetch?: Fetch };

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

/** Minimal *arr API client. The key goes in the X-Api-Key header, never in URLs or errors. */
export function arrClient(opts: ArrOptions, version: 'v1' | 'v3') {
  const fetchImpl = opts.fetch ?? fetch;
  const base = `${opts.url.replace(/\/+$/, '')}/api/${version}/`;

  async function get<T>(path: string): Promise<T> {
    const res = await fetchImpl(base + path, {
      headers: { 'X-Api-Key': opts.apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new ArrError(res.status, path);
    return (await res.json()) as T;
  }

  /** GET that returns `fallback` on 404, for endpoints that older versions lack. */
  async function optional<T>(path: string, fallback: T): Promise<T> {
    try {
      return await get<T>(path);
    } catch (e) {
      if (e instanceof ArrError && e.status === 404) return fallback;
      throw e;
    }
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

  return { get, optional, all };
}

export type ArrClient = ReturnType<typeof arrClient>;

/** Runs `fn` over items with at most `limit` in flight, preserving order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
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
  return { plan, tagLabels };
}
