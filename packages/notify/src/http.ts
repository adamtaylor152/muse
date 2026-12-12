import type { SocketFactory } from './smtp.ts';

export type FetchFn = typeof fetch;

export interface SendDeps {
  fetch?: FetchFn;
  socketFactory?: SocketFactory;
  now?: () => Date;
}

/** An error whose message is safe to show to users (plain language, no secrets). */
export class NotifyError extends Error {
  code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'NotifyError';
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

export async function request(f: FetchFn, label: string, url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  try {
    res = await f(url, { ...init, signal });
  } catch {
    throw new NotifyError(`Couldn't reach ${label}. Check the address and your network.`, 'unreachable');
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? ' Check the token or credentials.' : res.status === 404 ? ' Check the address.' : '';
    throw new NotifyError(`${label} rejected the notification (HTTP ${res.status}).${hint}`, `http_${res.status}`);
  }
  return res;
}

/** Encode a header value as RFC 2047 when it isn't plain ASCII. */
export function encodeWord(s: string): string {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}
