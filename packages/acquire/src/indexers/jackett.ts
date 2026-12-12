import { joinUrl, send, type FetchFn } from '../http.ts';
import type { Protocol } from '../types.ts';
import { child, children, parseXml, textOf } from '../xml.ts';
import type { IndexerKind } from './newznab.ts';

export interface JackettIndexer {
  id: string;
  name: string;
  description?: string;
  privacy: 'public' | 'semi-private' | 'private';
  protocol: Protocol;
  kind: IndexerKind;
  /** Individual per-indexer Torznab URL (`{base}/api/v2.0/indexers/{id}/results/torznab/api`). */
  url: string;
  apiKey: string;
  categories: number[];
}

const JACKETT_ALL_RE = /\/api\/v2\.0\/indexers\/all\/results\/torznab(?:\/api)?\/?(?:\?.*)?$/i;

/** Returns true if a URL points to Jackett's `/all/` aggregate Torznab endpoint (anti-pattern). */
export function isJackettAllUrl(rawUrl: string): boolean {
  return JACKETT_ALL_RE.test(rawUrl.trim());
}

/** Extracts the clean Jackett base URL (preserving any BasePathOverride like `/jackett`). */
export function normalizeJackettBase(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const u = new URL(trimmed);
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname
    .replace(/\/+$/, '')
    .replace(/\/api\/v2\.0\/.*$/i, '')
    .replace(/\/UI(?:\/.*)?$/i, '');
  return u.toString().replace(/\/+$/, '');
}

/**
 * Discovers all configured Jackett indexers using Jackett's API-key-only Torznab discovery endpoint:
 * `GET {base}/api/v2.0/indexers/all/results/torznab/api?apikey={key}&t=indexers&configured=true`
 * (works even when Jackett has an admin password set, with no cookie login required).
 */
export async function jackettIndexers(opts: { url: string; apiKey: string; fetch?: FetchFn }): Promise<JackettIndexer[]> {
  const base = normalizeJackettBase(opts.url);
  const qs = new URLSearchParams({ apikey: opts.apiKey, t: 'indexers', configured: 'true' });
  const endpoint = `${joinUrl(base, '/api/v2.0/indexers/all/results/torznab/api')}?${qs}`;
  const res = await send(opts.fetch ?? fetch, endpoint, {
    headers: { accept: 'application/xml, text/xml' },
  });
  const body = await res.text();
  if (res.status === 401 || res.status === 403) throw new Error('API key rejected');
  if (!res.ok) {
    const trimmed = body.trimStart();
    const head = trimmed.slice(0, 200).toLowerCase();
    if (trimmed.startsWith('<') && !head.startsWith('<!doctype html') && !head.startsWith('<html')) {
      let errRoot: ReturnType<typeof parseXml> | undefined;
      try { errRoot = parseXml(body); } catch { errRoot = undefined; }
      if (errRoot?.name === 'error') {
        if (errRoot.attrs.code === '100' || errRoot.attrs.code === '101' || errRoot.attrs.code === '102') {
          throw new Error('API key rejected');
        }
        throw new Error(errRoot.attrs.description || `Jackett returned error ${errRoot.attrs.code ?? res.status}`);
      }
    }
    throw new Error(`Jackett returned HTTP ${res.status}`);
  }

  const head = body.trimStart().slice(0, 200).toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) {
    throw new Error('Received an HTML page instead of Jackett XML — check your Jackett URL and Base Path');
  }

  const root = parseXml(body);
  if (root.name === 'error') {
    if (root.attrs.code === '100' || root.attrs.code === '101' || root.attrs.code === '102') {
      throw new Error('API key rejected');
    }
    throw new Error(root.attrs.description || `Jackett error ${root.attrs.code ?? ''}`.trim());
  }
  if (root.name !== 'indexers') {
    throw new Error(`Unexpected response from Jackett (expected <indexers>, got <${root.name}>)`);
  }

  return children(root, 'indexer')
    .filter((el) => el.attrs.id && el.attrs.configured !== 'false')
    .map((el) => {
      const id = el.attrs.id!;
      const title = textOf(el, 'title') || id;
      const description = textOf(el, 'description') || undefined;
      const rawType = textOf(el, 'type').toLowerCase();
      const privacy: JackettIndexer['privacy'] = rawType === 'private'
        ? 'private'
        : rawType === 'semi-private'
          ? 'semi-private'
          : 'public';
      const cats = children(child(child(el, 'caps'), 'categories'), 'category')
        .map((c) => Number(c.attrs.id))
        .filter(Number.isFinite);
      return {
        id,
        name: title,
        ...(description ? { description } : {}),
        privacy,
        protocol: 'torrent' as const,
        kind: 'torznab' as const,
        url: joinUrl(base, `/api/v2.0/indexers/${encodeURIComponent(id)}/results/torznab/api`),
        apiKey: opts.apiKey,
        categories: [...new Set(cats)],
      };
    });
}
