import { readFileSync } from 'node:fs';

export const fixture = <T = Record<string, unknown>>(name: string): T =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as T;

/** Fetch stub serving `routes` (path after /api/vN/ → JSON body); anything else is a 404. Records requested paths and API keys. */
export function stubFetch(routes: Record<string, unknown>, base: string) {
  const calls: { path: string; apiKey: string | null }[] = [];
  const fetch: typeof globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = url.slice(url.indexOf(base) + base.length);
    calls.push({ path, apiKey: new Headers(init?.headers).get('x-api-key') });
    return path in routes ? Response.json(routes[path]) : new Response('Not found', { status: 404 });
  };
  return { fetch, calls };
}
