export type Fetch = typeof fetch;

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string, body: string) {
    super(`HTTP ${status} for ${url}: ${body.slice(0, 200)}`);
    this.status = status;
    this.url = url;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GET/POST JSON. Retries 429 and 5xx up to 3 times, honouring Retry-After. A 404 throws HttpError(404): callers treat it as "deleted upstream". */
export async function requestJson<T>(fetchImpl: Fetch, url: string, init: RequestInit = {}, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    const res = await fetchImpl(url, { ...init, headers: { accept: 'application/json', ...init.headers } });
    if (res.ok) return (await res.json()) as T;
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || i >= attempts) throw new HttpError(res.status, url, await res.text());
    const after = Number(res.headers.get('retry-after'));
    await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** i);
  }
}
