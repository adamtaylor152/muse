import type { Fetch } from '../src/index.ts';

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

type Route = (call: Call) => unknown;

/** Stub fetch: first route whose key is a substring of the URL answers with JSON (undefined => empty 200). */
export function stubFetch(routes: Record<string, Route | object | undefined>): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const call: Call = {
      url: String(input),
      method: init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const key = Object.keys(routes).find((k) => call.url.includes(k));
    if (!key) return new Response('not found', { status: 404 });
    const r = routes[key];
    const data = typeof r === 'function' ? (r as Route)(call) : r;
    return new Response(data === undefined ? '' : JSON.stringify(data), { status: 200 });
  };
  return { fetch: impl as Fetch, calls };
}
