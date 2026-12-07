import { createHash } from 'node:crypto';
import type { FetchFn } from '../src/http.ts';

/** Fetch stub: records a clone of every request and answers via `handler`. */
export function stubFetch(handler: (req: Request, n: number) => Response | Promise<Response>): { fetch: FetchFn; calls: Request[] } {
  const calls: Request[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    calls.push(req.clone());
    return handler(req, calls.length - 1);
  }) as FetchFn;
  return { fetch: fetchFn, calls };
}

export const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });

export const xml = (body: string, status = 200): Response => new Response(body, { status, headers: { 'content-type': 'application/xml' } });

const INFO = 'd6:lengthi5e4:name9:demo.file12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaae';
/** A tiny valid torrent and its expected info hash. */
export const TORRENT = new TextEncoder().encode(`d8:announce14:http://tracker4:info${INFO}e`);
export const TORRENT_HASH = createHash('sha1').update(INFO).digest('hex');
export const MAGNET_HASH = '0123456789abcdef0123456789abcdef01234567';
export const MAGNET = `magnet:?xt=urn:btih:${MAGNET_HASH.toUpperCase()}&dn=demo`;
