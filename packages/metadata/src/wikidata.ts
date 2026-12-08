import { requestJson, type Fetch } from './http.ts';
import type { ChangeEvent } from './index.ts';

// Wikidata is CC0: the open-tier ID spine linking IMDb, TMDB, TVDB, MusicBrainz and AniDB.
// Both endpoints ask for a descriptive User-Agent. Merged items become redirects.

export type WikidataIds = {
  wikidataId: string;
  label: string | null;
  year: number | null;
  imdbId: string | null;
  tmdbMovieId: number | null;
  tmdbTvId: number | null;
  tvdbId: number | null;
  musicBrainzArtistId: string | null;
  musicBrainzReleaseGroupId: string | null;
  anidbId: number | null;
};

export type WikidataLookup = { imdbId: string } | { tmdbMovieId: number } | { tvdbId: number } | { wikidataId: string };

export type WikidataEntity = { id: string; label: string | null; description: string | null; redirect: ChangeEvent | undefined };

type Binding = Record<string, { type: string; value: string } | undefined>;
type SparqlResults = { results: { bindings: Binding[] } };

/** Variable name → Wikidata property. */
const PROPS = {
  imdb: 'P345',
  tmdbMovie: 'P4947',
  tmdbTv: 'P4983',
  tvdb: 'P4835',
  mbArtist: 'P434',
  mbReleaseGroup: 'P436',
  anidb: 'P5646',
} as const;

const QID = /^Q\d+$/;
const IMDB = /^(tt|nm)\d+$/;

/** Builds the lookup query. Values are validated against strict patterns before being embedded, so the query cannot be injected. */
export function wikidataIdsQuery(by: WikidataLookup): string {
  let anchor: string;
  if ('wikidataId' in by) {
    if (!QID.test(by.wikidataId)) throw new Error(`Not a Wikidata item id: ${by.wikidataId}`);
    anchor = `VALUES ?item { wd:${by.wikidataId} }`;
  } else if ('imdbId' in by) {
    if (!IMDB.test(by.imdbId)) throw new Error(`Not an IMDb id: ${by.imdbId}`);
    anchor = `?item wdt:${PROPS.imdb} "${by.imdbId}" .`;
  } else {
    const [prop, n] = 'tmdbMovieId' in by ? [PROPS.tmdbMovie, by.tmdbMovieId] : [PROPS.tvdb, by.tvdbId];
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`Not a numeric id: ${n}`);
    anchor = `?item wdt:${prop} "${n}" .`;
  }
  const optionals = Object.entries(PROPS)
    .map(([v, p]) => `OPTIONAL { ?item wdt:${p} ?${v} . }`)
    .join('\n  ');
  return `SELECT ?item ?itemLabel ?published ?started ${Object.keys(PROPS).map((v) => `?${v}`).join(' ')} WHERE {
  ${anchor}
  ${optionals}
  OPTIONAL { ?item wdt:P577 ?published . }
  OPTIONAL { ?item wdt:P580 ?started . }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
}`;
}

const num = (s: string | undefined) => {
  const n = s === undefined ? NaN : Number(s);
  return Number.isSafeInteger(n) ? n : null;
};
const yearOf = (s: string | undefined) => {
  const m = s ? /^(-?\d{1,4})-/.exec(s.replace(/^\+/, '')) : null;
  return m?.[1] ? Number(m[1]) : null;
};

/**
 * Folds SPARQL rows (one per combination of multi-valued properties) into one record per item.
 * The first value seen wins for each id; the earliest date wins for the year. Several items can
 * share an external id when Wikidata has duplicates, so the result is a list.
 */
export function parseWikidataIds(json: SparqlResults): WikidataIds[] {
  const byItem = new Map<string, WikidataIds>();
  for (const row of json.results.bindings) {
    const uri = row.item?.value;
    if (!uri) continue;
    const qid = uri.slice(uri.lastIndexOf('/') + 1);
    let rec = byItem.get(qid);
    if (!rec) {
      const label = row.itemLabel?.value;
      rec = {
        wikidataId: qid,
        // The label service falls back to the bare QID when no English label exists.
        label: label && label !== qid ? label : null,
        year: null,
        imdbId: null,
        tmdbMovieId: null,
        tmdbTvId: null,
        tvdbId: null,
        musicBrainzArtistId: null,
        musicBrainzReleaseGroupId: null,
        anidbId: null,
      };
      byItem.set(qid, rec);
    }
    const v = (k: string) => row[k]?.value;
    rec.imdbId ??= v('imdb') ?? null;
    rec.tmdbMovieId ??= num(v('tmdbMovie'));
    rec.tmdbTvId ??= num(v('tmdbTv'));
    rec.tvdbId ??= num(v('tvdb'));
    rec.musicBrainzArtistId ??= v('mbArtist') ?? null;
    rec.musicBrainzReleaseGroupId ??= v('mbReleaseGroup') ?? null;
    rec.anidbId ??= num(v('anidb'));
    for (const y of [yearOf(v('published')), yearOf(v('started'))]) {
      if (y !== null && (rec.year === null || y < rec.year)) rec.year = y;
    }
  }
  return [...byItem.values()];
}

type RawEntities = {
  entities: Record<
    string,
    {
      id: string;
      missing?: string;
      redirects?: { from: string; to: string };
      labels?: Record<string, { value: string }>;
      descriptions?: Record<string, { value: string }>;
    }
  >;
};

export class Wikidata {
  #fetch: Fetch;
  #userAgent: string;
  #sparql: string;
  #api: string;

  constructor(opts: { userAgent: string; fetch?: Fetch; sparqlUrl?: string; apiUrl?: string }) {
    if (!opts.userAgent) throw new Error('Wikidata user agent missing');
    this.#userAgent = opts.userAgent;
    this.#fetch = opts.fetch ?? fetch;
    this.#sparql = opts.sparqlUrl ?? 'https://query.wikidata.org/sparql';
    this.#api = opts.apiUrl ?? 'https://www.wikidata.org/w/api.php';
  }

  /** Cross-provider ids, label and year for the item(s) matching one known id. Empty when Wikidata has no match. */
  async idsFor(by: WikidataLookup): Promise<WikidataIds[]> {
    const q = new URLSearchParams({ query: wikidataIdsQuery(by), format: 'json' });
    const res = await requestJson<SparqlResults>(this.#fetch, `${this.#sparql}?${q}`, {
      headers: { accept: 'application/sparql-results+json', 'user-agent': this.#userAgent },
    });
    return parseWikidataIds(res);
  }

  /**
   * Duplicate IDs Wikidata has withdrawn: a deprecated value (reason "withdrawn identifier value") beside a current
   * value of the same property on one item. Old IDs pointing at more than one current ID are left out as ambiguous.
   */
  async withdrawnIds(property: 'P4835' | 'P4947' | 'P4983'): Promise<{ from: string; to: string }[]> {
    const query = `SELECT ?old ?new WHERE { ?item p:${property} ?d . ?d ps:${property} ?old ; wikibase:rank wikibase:DeprecatedRank ; pq:P2241 wd:Q21441764 .
      ?item p:${property} ?c . ?c ps:${property} ?new ; wikibase:rank ?r . FILTER(?r != wikibase:DeprecatedRank) }`;
    const res = await requestJson<SparqlResults>(this.#fetch, `${this.#sparql}?${new URLSearchParams({ query, format: 'json' })}`, {
      headers: { accept: 'application/sparql-results+json', 'user-agent': this.#userAgent },
    });
    const targets = new Map<string, Set<string>>();
    for (const b of res.results.bindings) {
      const from = b.old?.value, to = b.new?.value;
      if (from && to && from !== to) targets.set(from, (targets.get(from) ?? new Set()).add(to));
    }
    return [...targets].filter(([, to]) => to.size === 1).map(([from, to]) => ({ from, to: [...to][0]! }));
  }

  /** One item via wbgetentities. Undefined when deleted; `redirect` is set when the QID was merged into another item. */
  async entity(qid: string, opts: { language?: string; at?: number } = {}): Promise<WikidataEntity | undefined> {
    if (!QID.test(qid)) throw new Error(`Not a Wikidata item id: ${qid}`);
    const language = opts.language ?? 'en';
    const q = new URLSearchParams({ action: 'wbgetentities', ids: qid, props: 'labels|descriptions', languages: language, format: 'json' });
    const res = await requestJson<RawEntities>(this.#fetch, `${this.#api}?${q}`, { headers: { 'user-agent': this.#userAgent } });
    const e = res.entities[qid] ?? Object.values(res.entities)[0];
    if (!e || e.missing !== undefined) return undefined;
    const target = e.redirects?.to ?? e.id;
    const redirect: ChangeEvent | undefined =
      target !== qid
        ? { kind: 'redirected', provider: 'wikidata', namespace: 'item', value: qid, redirectTo: target, at: opts.at ?? Math.floor(Date.now() / 1000) }
        : undefined;
    return { id: target, label: e.labels?.[language]?.value ?? null, description: e.descriptions?.[language]?.value ?? null, redirect };
  }

  /**
   * Items merged since an ISO time: recent changes that left a redirect behind, resolved to where they point now.
   * Returns the redirects and the newest change time seen (the next `since`).
   */
  async merges(since: string, opts: { maxPages?: number } = {}): Promise<{ events: ChangeEvent[]; latest: string }> {
    const changed = new Map<string, string>();
    let latest = since;
    let next: string | undefined;
    for (let page = 0; page < (opts.maxPages ?? 10); page++) {
      const q = new URLSearchParams({
        action: 'query', list: 'recentchanges', rcnamespace: '0', rcshow: 'redirect', rctype: 'edit', rcprop: 'title|timestamp',
        rcdir: 'newer', rcstart: since, rclimit: '500', format: 'json', ...(next ? { rccontinue: next } : {}),
      });
      const res = await requestJson<{ query?: { recentchanges: { title: string; timestamp: string }[] }; continue?: { rccontinue: string } }>(
        this.#fetch, `${this.#api}?${q}`, { headers: { 'user-agent': this.#userAgent } });
      for (const c of res.query?.recentchanges ?? []) {
        if (QID.test(c.title)) changed.set(c.title, c.timestamp);
        if (c.timestamp > latest) latest = c.timestamp;
      }
      next = res.continue?.rccontinue;
      if (!next) break;
    }
    const events: ChangeEvent[] = [];
    const titles = [...changed.keys()];
    for (let i = 0; i < titles.length; i += 50) {
      const q = new URLSearchParams({ action: 'query', titles: titles.slice(i, i + 50).join('|'), redirects: '1', format: 'json' });
      const res = await requestJson<{ query?: { redirects?: { from: string; to: string }[] } }>(this.#fetch, `${this.#api}?${q}`, { headers: { 'user-agent': this.#userAgent } });
      for (const r of res.query?.redirects ?? []) {
        if (QID.test(r.to) && r.to !== r.from) events.push({ kind: 'redirected', provider: 'wikidata', namespace: 'item', value: r.from, redirectTo: r.to, at: Math.floor(Date.parse(changed.get(r.from)!) / 1000) });
      }
    }
    return { events, latest };
  }
}
