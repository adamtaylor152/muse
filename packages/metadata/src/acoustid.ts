import { requestJson, type Fetch } from './http.ts';

// AcoustID maps audio fingerprints to MusicBrainz recordings. Computing the fingerprint is out of
// scope here: the input is the `FINGERPRINT=` and `DURATION=` output of chromaprint's `fpcalc`.
// Public API limit is 3 requests per second per client key.

export type AcoustIdRecording = {
  mbid: string;
  title: string | null;
  durationSec: number | null;
  artists: { mbid: string; name: string }[];
  releaseGroups: { mbid: string; title: string; type: string | null }[];
};

export type AcoustIdMatch = { acoustId: string; score: number; recordings: AcoustIdRecording[] };

type Raw = {
  status: 'ok' | 'error';
  error?: { code: number; message: string };
  results?: {
    id: string;
    score: number;
    recordings?: {
      id: string;
      title?: string;
      duration?: number;
      artists?: { id: string; name: string }[];
      releasegroups?: { id: string; title: string; type?: string }[];
    }[];
  }[];
};

export class AcoustId {
  #clientKey: string;
  #fetch: Fetch;
  #base: string;

  constructor(opts: { clientKey: string; fetch?: Fetch; baseUrl?: string }) {
    if (!opts.clientKey) throw new Error('AcoustID client key missing');
    this.#clientKey = opts.clientKey;
    this.#fetch = opts.fetch ?? fetch;
    this.#base = opts.baseUrl ?? 'https://api.acoustid.org/v2';
  }

  /** Matches sorted by score (0-1), best first. Uses POST so long fingerprints and the key stay out of the URL. */
  async lookup(fingerprint: string, durationSec: number): Promise<AcoustIdMatch[]> {
    const body = new URLSearchParams({
      client: this.#clientKey,
      meta: 'recordings releasegroups',
      duration: String(Math.round(durationSec)),
      fingerprint,
    });
    const res = await requestJson<Raw>(this.#fetch, `${this.#base}/lookup`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (res.status !== 'ok') throw new Error(`AcoustID lookup failed: ${res.error?.message ?? 'unknown error'}`);
    return (res.results ?? [])
      .map((r) => ({
        acoustId: r.id,
        score: r.score,
        recordings: (r.recordings ?? []).map((rec) => ({
          mbid: rec.id,
          title: rec.title ?? null,
          durationSec: rec.duration ?? null,
          artists: (rec.artists ?? []).map((a) => ({ mbid: a.id, name: a.name })),
          releaseGroups: (rec.releasegroups ?? []).map((g) => ({ mbid: g.id, title: g.title, type: g.type ?? null })),
        })),
      }))
      .sort((a, b) => b.score - a.score);
  }
}
