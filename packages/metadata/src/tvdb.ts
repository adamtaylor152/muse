import { HttpError, requestJson, type Fetch } from './http.ts';
import type { ChangeEvent } from './index.ts';

/** One row of TheTVDB v4 GET /updates (fields per the public swagger). */
export type TvdbEntityUpdate = {
  entityType: string;
  recordType?: string;
  recordId: number;
  methodInt: number; // 1 created, 2 updated, 3 deleted
  method?: string;
  timeStamp: number;
  seriesId?: number;
  mergeToId?: number;
  mergeToType?: string;
};

type Envelope<T> = { status: string; data: T; links?: { next?: string | null } };

export class Tvdb {
  #apiKey: string;
  #pin: string | undefined;
  #fetch: Fetch;
  #base: string;
  #token: string | undefined;

  constructor(opts: { apiKey: string; pin?: string; fetch?: Fetch; baseUrl?: string }) {
    if (!opts.apiKey) throw new Error('TVDB api key missing');
    this.#apiKey = opts.apiKey;
    this.#pin = opts.pin;
    this.#fetch = opts.fetch ?? fetch;
    this.#base = opts.baseUrl ?? 'https://api4.thetvdb.com/v4';
  }

  async #login(): Promise<string> {
    const body = this.#pin ? { apikey: this.#apiKey, pin: this.#pin } : { apikey: this.#apiKey };
    const res = await requestJson<Envelope<{ token: string }>>(this.#fetch, `${this.#base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    this.#token = res.data.token;
    return this.#token;
  }

  /** Authenticated GET; logs in lazily and once more if the month-long token expired. */
  async #get<T>(path: string): Promise<Envelope<T>> {
    const call = async (token: string) =>
      requestJson<Envelope<T>>(this.#fetch, `${this.#base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    try {
      return await call(this.#token ?? (await this.#login()));
    } catch (err) {
      if (err instanceof HttpError && err.status === 401) return call(await this.#login());
      throw err;
    }
  }

  async series(id: number) {
    return (await this.#get<Record<string, unknown>>(`/series/${id}/extended?short=true`)).data;
  }

  /** Episodes for one ordering: default (aired), dvd, absolute, alternate, regional... */
  async episodes(id: number, seasonType = 'default', page = 0) {
    const res = await this.#get<{ episodes: Record<string, unknown>[] }>(`/series/${id}/episodes/${encodeURIComponent(seasonType)}?page=${page}`);
    return { episodes: res.data.episodes, hasMore: Boolean(res.links?.next) };
  }

  /** Everything TVDB has on a series or film: characters, artwork, seasons, companies, lists, trailers and every translation. */
  async full(kind: 'series' | 'movies', id: number) {
    return (await this.#get<Record<string, unknown>>(`/${kind}/${id}/extended?meta=translations`)).data;
  }

  /** Series, films and episodes that carry another site's ID (IMDb "tt…", TMDB…). None found: an empty list. */
  async remoteId(id: string) {
    try {
      return (await this.#get<{ series?: { id: number }; movie?: { id: number } }[] | null>(`/search/remoteid/${encodeURIComponent(id)}`)).data ?? [];
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return [];
      throw err;
    }
  }

  async movie(id: number) {
    return (await this.#get<Record<string, unknown>>(`/movies/${id}/extended?short=true`)).data;
  }

  /** Searches TheTVDB v4 by title (useful for anime romaji and international series). */
  async search(query: string, opts: { type?: 'series' | 'movie'; year?: number; limit?: number } = {}) {
    const q = new URLSearchParams({ query, limit: String(opts.limit ?? 8) });
    if (opts.type) q.set('type', opts.type);
    if (opts.year) q.set('year', String(opts.year));
    const res = await this.#get<{
      tvdb_id?: string | number;
      id?: string;
      name?: string;
      year?: string;
      country?: string;
      translations?: Record<string, string>;
      aliases?: string[];
      remote_ids?: { id: string; sourceName?: string }[];
    }[] | null>(`/search?${q}`);
    return res.data ?? [];
  }

  /** `since` is Unix seconds and must be under 90 days old (API limit). */
  async updates(since: number, opts: { type?: string; action?: 'create' | 'update' | 'delete'; page?: number } = {}) {
    const q = new URLSearchParams({ since: String(since), page: String(opts.page ?? 0) });
    if (opts.type) q.set('type', opts.type);
    if (opts.action) q.set('action', opts.action);
    const res = await this.#get<TvdbEntityUpdate[] | null>(`/updates?${q}`);
    return { updates: res.data ?? [], hasMore: Boolean(res.links?.next) };
  }
}

const NAMESPACES: Record<string, string> = { series: 'series', episodes: 'episode', seasons: 'season', movies: 'movie', people: 'person' };

const keepLatest = (latest: Map<string, ChangeEvent>, e: ChangeEvent, tag = '') => {
  const key = `${tag}${e.namespace}:${e.value}`;
  const prev = latest.get(key);
  if (!prev || prev.at <= e.at) latest.set(key, e);
};

/** Turns /updates rows into change events. A delete carrying mergeToId is a merge, i.e. a redirect, never a plain delete. Keeps the latest event per record. */
export function tvdbChangeEvents(rows: TvdbEntityUpdate[]): ChangeEvent[] {
  const latest = new Map<string, ChangeEvent>();
  for (const row of rows) {
    const namespace = NAMESPACES[row.entityType] ?? row.entityType;
    const base = { provider: 'tvdb', namespace, value: String(row.recordId), at: row.timeStamp };
    const event: ChangeEvent =
      row.methodInt === 3
        ? row.mergeToId
          ? { ...base, kind: 'redirected', redirectTo: String(row.mergeToId) }
          : { ...base, kind: 'deleted' }
        : { ...base, kind: 'updated' };
    keepLatest(latest, event);
    // ponytail: only season adds/removals count as a reorder; renumbered episodes inside a season show up as plain updates.
    if (row.entityType === 'seasons' && row.methodInt !== 2 && row.seriesId) {
      keepLatest(latest, { provider: 'tvdb', namespace: 'series', value: String(row.seriesId), at: row.timeStamp, kind: 'reordered' }, 'reordered');
    }
  }
  return [...latest.values()];
}
