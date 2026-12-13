import { requestJson, type Fetch } from './http.ts';

type Kind = 'movie' | 'tv';

export class Tmdb {
  #key: string;
  #fetch: Fetch;
  #base: string;
  #language: string;

  /** Accepts either a v3 API key or a v4 read-access token (JWT, starts with "eyJ"). */
  constructor(opts: { apiKey: string; language?: string; fetch?: Fetch; baseUrl?: string }) {
    if (!opts.apiKey) throw new Error('TMDB api key missing');
    this.#key = opts.apiKey;
    this.#fetch = opts.fetch ?? fetch;
    this.#base = opts.baseUrl ?? 'https://api.themoviedb.org/3';
    this.#language = opts.language ?? 'en-US';
  }

  /** Raw GET for any v3 path, e.g. get('/trending/all/week'). */
  get<T>(path: string, params: Record<string, string> = {}, opts?: { headers?: Record<string, string>; attempts?: number }): Promise<T> {
    return this.#get<T>(path, params, opts);
  }

  #get<T>(path: string, params: Record<string, string> = {}, opts?: { headers?: Record<string, string>; attempts?: number }): Promise<T> {
    const bearer = this.#key.startsWith('eyJ');
    const q = new URLSearchParams({ language: this.#language, ...params, ...(bearer ? {} : { api_key: this.#key }) });
    const headers: Record<string, string> = { ...(opts?.headers ?? {}), ...(bearer ? { authorization: `Bearer ${this.#key}` } : {}) };
    return requestJson<T>(
      this.#fetch,
      `${this.#base}${path}?${q}`,
      Object.keys(headers).length ? { headers } : {},
      opts?.attempts,
    );
  }

  movie(id: number) {
    return this.#get<{ id: number } & Record<string, unknown>>(`/movie/${id}`, { append_to_response: 'external_ids,release_dates,alternative_titles,images', include_image_language: 'en,null' });
  }

  tv(id: number) {
    return this.#get<{ id: number } & Record<string, unknown>>(`/tv/${id}`, { append_to_response: 'external_ids,alternative_titles,content_ratings,images', include_image_language: 'en,null' });
  }

  find(externalId: string, source: 'imdb_id' | 'tvdb_id', opts?: { headers?: Record<string, string>; attempts?: number }) {
    return this.#get<{ movie_results: { id: number }[]; tv_results: { id: number }[] }>(`/find/${encodeURIComponent(externalId)}`, { external_source: source }, opts);
  }

  /** Which fields of one title changed in a window of at most 14 days. */
  async itemChanges(kind: Kind, id: number, opts: { startDate?: string; endDate?: string } = {}) {
    const p: Record<string, string> = {};
    if (opts.startDate) p.start_date = opts.startDate;
    if (opts.endDate) p.end_date = opts.endDate;
    return (await this.#get<{ changes: { key: string }[] }>(`/${kind}/${id}/changes`, p)).changes.map((c) => c.key);
  }

  /** IDs changed in a window of at most 14 days (dates as YYYY-MM-DD). */
  changes(kind: Kind, opts: { startDate?: string; endDate?: string; page?: number } = {}) {
    const p: Record<string, string> = { page: String(opts.page ?? 1) };
    if (opts.startDate) p.start_date = opts.startDate;
    if (opts.endDate) p.end_date = opts.endDate;
    return this.#get<{ results: { id: number; adult: boolean | null }[]; page: number; total_pages: number }>(`/${kind}/changes`, p);
  }
}

/** TMDB silently serves the surviving record for a merged ID: a different `id` in the body means a redirect. */
export function detectRedirect(requestedId: number, returned: { id: number }): number | undefined {
  return returned.id !== requestedId ? returned.id : undefined;
}

const exportIds = (ndjson: string) =>
  new Set(ndjson.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { id: number }).id));

/** Diffs two daily ID export files (one JSON object per line): IDs that vanished are deletion candidates, to be quarantined, not applied immediately. */
export function exportDeletionCandidates(previous: string, current: string): number[] {
  const now = exportIds(current);
  return [...exportIds(previous)].filter((id) => !now.has(id)).sort((a, b) => a - b);
}
