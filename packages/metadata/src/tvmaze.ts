import { requestJson, type Fetch } from './http.ts';

// TVmaze data is CC BY-SA 4.0: credit TVmaze wherever it is shown or redistributed.
// Public API, no key; limit ~20 calls / 10 s (429s are retried by requestJson).

export type TvmazeShow = {
  id: number;
  name: string;
  status: string;
  premiered: string | null;
  ended: string | null;
  externals: { tvrage: number | null; thetvdb: number | null; imdb: string | null };
  updated: number;
  _embedded?: { episodes: { id: number; name: string; season: number; number: number | null; type: string; airdate: string; runtime: number | null }[] };
};

export class Tvmaze {
  #fetch: Fetch;
  #base: string;

  constructor(opts: { fetch?: Fetch; baseUrl?: string } = {}) {
    this.#fetch = opts.fetch ?? fetch;
    this.#base = opts.baseUrl ?? 'https://api.tvmaze.com';
  }

  show(id: number) {
    return requestJson<TvmazeShow>(this.#fetch, `${this.#base}/shows/${id}?embed=episodes`);
  }

  /** The show with its cast, crew, seasons, episodes and other names. */
  full(id: number) {
    return requestJson<TvmazeShow & { _embedded?: Record<string, unknown> }>(this.#fetch, `${this.#base}/shows/${id}?${['cast', 'crew', 'seasons', 'episodes', 'akas'].map((e) => `embed[]=${e}`).join('&')}`);
  }

  lookup(by: { thetvdb: number } | { imdb: string }) {
    return requestJson<TvmazeShow>(this.#fetch, `${this.#base}/lookup/shows?${new URLSearchParams(Object.entries(by).map(([k, v]) => [k, String(v)]))}`);
  }

  /** Map of show id → last-updated Unix time, for the given window. */
  updates(since: 'day' | 'week' | 'month') {
    return requestJson<Record<string, number>>(this.#fetch, `${this.#base}/updates/shows?since=${since}`);
  }
}
