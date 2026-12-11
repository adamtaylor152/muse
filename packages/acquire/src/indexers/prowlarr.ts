import { joinUrl, send, type FetchFn } from '../http.ts';
import type { ClientDiagnostic, Protocol } from '../types.ts';
import type { IndexerKind } from './newznab.ts';

export interface ProwlarrIndexerOptions {
  enableRss?: boolean;
  enableAutomaticSearch?: boolean;
  enableInteractiveSearch?: boolean;
  minimumSeeders?: number;
  minSeedRatio?: number;
  minSeedTimeMinutes?: number;
  dailyApiLimit?: number;
  dailyGrabLimit?: number;
}

export interface ProwlarrIndexer {
  id: number;
  name: string;
  protocol: Protocol;
  kind: IndexerKind;
  /** Torznab/Newznab endpoint proxied by Prowlarr. */
  url: string;
  apiKey: string;
  priority?: number;
  privacy?: 'public' | 'semiPrivate' | 'private';
  failing?: boolean;
  disabledTill?: string | null;
  options?: ProwlarrIndexerOptions;
}

export interface ProwlarrInspection {
  version?: string;
  indexers: ProwlarrIndexer[];
  healthWarnings: ClientDiagnostic[];
  failingCount: number;
}

type RawProwlarrField = { name?: string; value?: unknown };
type RawProwlarrIndexer = {
  id: number;
  name: string;
  protocol: string;
  enable?: boolean;
  priority?: number;
  privacy?: string;
  appProfileId?: number;
  supportsRss?: boolean;
  supportsSearch?: boolean;
  fields?: RawProwlarrField[];
};

type RawAppProfile = {
  id: number;
  enableRss?: boolean;
  enableAutomaticSearch?: boolean;
  enableInteractiveSearch?: boolean;
  minimumSeeders?: number;
};

type RawIndexerStatus = {
  indexerId: number;
  mostRecentFailure?: string;
  disabledTill?: string;
};

type RawHealth = {
  source?: string;
  type?: string;
  message?: string;
};

/** Strips any trailing `/api/v1...` so base URLs with a urlBase prefix (e.g. `http://host:9696/prowlarr`) stay intact. */
function normalizeProwlarrBase(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '').replace(/\/api\/v1(?:\/.*)?$/i, '');
}

function numVal(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function extractOptions(raw: RawProwlarrIndexer, profile?: RawAppProfile): ProwlarrIndexerOptions | undefined {
  const fields = new Map<string, unknown>((raw.fields ?? []).filter((f) => f.name).map((f) => [f.name!, f.value]));
  const opts: ProwlarrIndexerOptions = {};

  if (profile) {
    if (typeof profile.enableRss === 'boolean') opts.enableRss = profile.enableRss;
    if (typeof profile.enableAutomaticSearch === 'boolean') opts.enableAutomaticSearch = profile.enableAutomaticSearch;
    if (typeof profile.enableInteractiveSearch === 'boolean') opts.enableInteractiveSearch = profile.enableInteractiveSearch;
  } else {
    if (raw.supportsRss === false) opts.enableRss = false;
  }

  const minSeeders = numVal(fields.get('torrentBaseSettings.appMinimumSeeders'))
    ?? numVal(fields.get('minimumSeeders'))
    ?? (typeof profile?.minimumSeeders === 'number' ? profile.minimumSeeders : undefined);
  if (minSeeders !== undefined && minSeeders >= 0) opts.minimumSeeders = Math.round(minSeeders);

  const seedRatio = numVal(fields.get('torrentBaseSettings.seedRatio'));
  if (seedRatio !== undefined && seedRatio > 0) opts.minSeedRatio = seedRatio;

  const seedTime = numVal(fields.get('torrentBaseSettings.seedTime'));
  const packSeedTime = numVal(fields.get('torrentBaseSettings.packSeedTime'));
  const effectiveSeedTime = Math.max(seedTime ?? 0, packSeedTime ?? 0);
  if (effectiveSeedTime > 0) opts.minSeedTimeMinutes = Math.round(effectiveSeedTime);

  // limitsUnit: 0 = Day, 1 = Hour. Only map daily budgets directly (hourly limits aren't daily caps).
  const limitsUnit = numVal(fields.get('baseSettings.limitsUnit')) ?? 0;
  if (limitsUnit === 0) {
    const queryLimit = numVal(fields.get('baseSettings.queryLimit'));
    if (queryLimit !== undefined && queryLimit > 0) opts.dailyApiLimit = Math.round(queryLimit);
    const grabLimit = numVal(fields.get('baseSettings.grabLimit'));
    if (grabLimit !== undefined && grabLimit > 0) opts.dailyGrabLimit = Math.round(grabLimit);
  }

  return Object.keys(opts).length ? opts : undefined;
}

async function prowlarrJson<T>(fetchFn: FetchFn, base: string, path: string, apiKey: string): Promise<T> {
  const res = await send(fetchFn, joinUrl(base, path), {
    headers: { 'x-api-key': apiKey, accept: 'application/json' },
  });
  if (res.status === 401 || res.status === 403) throw new Error('API key rejected');
  if (!res.ok) throw new Error(`Prowlarr returned HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** Lists Prowlarr's enabled indexers as Torznab/Newznab endpoints (`${base}/{id}/api`), preserving H&R/limit metadata when present. */
export async function prowlarrIndexers(opts: { url: string; apiKey: string; fetch?: FetchFn }): Promise<ProwlarrIndexer[]> {
  const base = normalizeProwlarrBase(opts.url);
  const list = await prowlarrJson<RawProwlarrIndexer[]>(opts.fetch ?? fetch, base, '/api/v1/indexer', opts.apiKey);
  return list
    .filter((i) => i.enable !== false && (i.protocol === 'torrent' || i.protocol === 'usenet'))
    .map((i) => {
      const extracted = extractOptions(i);
      const privacy = i.privacy === 'public' || i.privacy === 'semiPrivate' || i.privacy === 'private' ? i.privacy : undefined;
      return {
        id: i.id,
        name: i.name,
        protocol: i.protocol as Protocol,
        kind: i.protocol === 'torrent' ? 'torznab' : 'newznab',
        url: joinUrl(base, `/${i.id}/api`),
        apiKey: opts.apiKey,
        ...(typeof i.priority === 'number' ? { priority: i.priority } : {}),
        ...(privacy ? { privacy } : {}),
        ...(extracted ? { options: extracted } : {}),
      };
    });
}

/** Deeply inspects Prowlarr: version, indexers with app-profile & H&R options, failing indexer status, and Prowlarr health warnings. */
export async function prowlarrInspect(opts: { url: string; apiKey: string; fetch?: FetchFn }): Promise<ProwlarrInspection> {
  const base = normalizeProwlarrBase(opts.url);
  const fetchFn = opts.fetch ?? fetch;
  const list = await prowlarrJson<RawProwlarrIndexer[]>(fetchFn, base, '/api/v1/indexer', opts.apiKey);
  const [sysStatus, profiles, statuses, health] = await Promise.all([
    prowlarrJson<{ version?: string; appName?: string }>(fetchFn, base, '/api/v1/system/status', opts.apiKey).catch(() => null),
    prowlarrJson<RawAppProfile[]>(fetchFn, base, '/api/v1/appprofile', opts.apiKey).catch(() => []),
    prowlarrJson<RawIndexerStatus[]>(fetchFn, base, '/api/v1/indexerstatus', opts.apiKey).catch(() => []),
    prowlarrJson<RawHealth[]>(fetchFn, base, '/api/v1/health', opts.apiKey).catch(() => []),
  ]);

  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  const now = Date.now();
  const statusMap = new Map(statuses.map((s) => [s.indexerId, s]));

  const indexers: ProwlarrIndexer[] = list
    .filter((i) => i.enable !== false && (i.protocol === 'torrent' || i.protocol === 'usenet'))
    .map((i) => {
      const profile = i.appProfileId !== undefined ? profileMap.get(i.appProfileId) : undefined;
      const st = statusMap.get(i.id);
      const failing = Boolean(st?.disabledTill && Date.parse(st.disabledTill) > now);
      const extracted = extractOptions(i, profile);
      const privacy = i.privacy === 'public' || i.privacy === 'semiPrivate' || i.privacy === 'private' ? i.privacy : undefined;
      return {
        id: i.id,
        name: i.name,
        protocol: i.protocol as Protocol,
        kind: i.protocol === 'torrent' ? 'torznab' : 'newznab',
        url: joinUrl(base, `/${i.id}/api`),
        apiKey: opts.apiKey,
        ...(typeof i.priority === 'number' ? { priority: i.priority } : {}),
        ...(privacy ? { privacy } : {}),
        failing,
        disabledTill: failing ? (st?.disabledTill ?? null) : null,
        ...(extracted ? { options: extracted } : {}),
      };
    });

  const healthWarnings: ClientDiagnostic[] = (Array.isArray(health) ? health : [])
    .filter((h) => h.message?.trim() && h.type !== 'ok')
    .map((h) => ({
      code: `prowlarr-${(h.source ?? 'health').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      severity: h.type === 'error' ? 'error' : h.type === 'warning' ? 'warning' : 'info',
      title: `Prowlarr: ${h.source || 'Health check'}`,
      detail: h.message!.trim(),
    }));

  const failingCount = indexers.filter((i) => i.failing).length;
  return {
    ...(sysStatus?.version ? { version: sysStatus.version } : {}),
    indexers,
    healthWarnings,
    failingCount,
  };
}
