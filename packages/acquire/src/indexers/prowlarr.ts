import { joinUrl, send, type FetchFn } from '../http.ts';
import type { Protocol } from '../types.ts';
import type { IndexerKind } from './newznab.ts';

export interface ProwlarrIndexer {
  id: number;
  name: string;
  protocol: Protocol;
  kind: IndexerKind;
  /** Torznab/Newznab endpoint proxied by Prowlarr. */
  url: string;
  apiKey: string;
}

/** Lists Prowlarr's enabled indexers as Torznab/Newznab endpoints (`${base}/{id}/api`). */
export async function prowlarrIndexers(opts: { url: string; apiKey: string; fetch?: FetchFn }): Promise<ProwlarrIndexer[]> {
  const res = await send(opts.fetch ?? fetch, joinUrl(opts.url, '/api/v1/indexer'), {
    headers: { 'x-api-key': opts.apiKey, accept: 'application/json' },
  });
  if (res.status === 401 || res.status === 403) throw new Error('API key rejected');
  if (!res.ok) throw new Error(`Prowlarr returned HTTP ${res.status}`);
  const list = (await res.json()) as { id: number; name: string; protocol: string; enable?: boolean }[];
  return list
    .filter((i) => i.enable !== false && (i.protocol === 'torrent' || i.protocol === 'usenet'))
    .map((i) => ({
      id: i.id,
      name: i.name,
      protocol: i.protocol as Protocol,
      kind: i.protocol === 'torrent' ? 'torznab' : 'newznab',
      url: joinUrl(opts.url, `/${i.id}/api`),
      apiKey: opts.apiKey,
    }));
}
