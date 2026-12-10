import { joinUrl, send, type FetchFn } from '../http.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';

interface SabQueueSlot {
  nzo_id: string;
  filename: string;
  cat?: string;
  mb: string;
  mbleft: string;
  percentage: string;
  status: string;
  timeleft?: string;
}

interface SabHistorySlot {
  nzo_id: string;
  name: string;
  category?: string;
  bytes: number;
  status: string;
  fail_message?: string;
  storage?: string;
}

const MB = 1024 * 1024;

function parseTimeLeft(s?: string): number | undefined {
  if (!s) return undefined;
  // "1:02:03:04" (d:h:m:s) or "02:03:04"
  const parts = s.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return undefined;
  const secs = parts.reduce((acc, p, i) => acc + p * [1, 60, 3600, 86400][parts.length - 1 - i]!, 0);
  return secs > 0 ? secs : undefined;
}

function queueState(status: string): QueueState {
  if (status === 'Paused') return 'paused';
  if (status === 'Downloading' || status === 'Fetching' || status === 'Grabbing') return 'downloading';
  return 'queued';
}

function historyState(status: string): QueueState {
  if (status === 'Completed') return 'completed';
  if (status === 'Failed') return 'failed';
  return 'downloading'; // post-processing: Verifying, Repairing, Extracting, Moving, Running, Queued
}

/** SABnzbd API client (api key in query string, JSON output). */
export class SabnzbdClient implements DownloadClient {
  readonly protocol = 'usenet';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    this.endpoint = joinUrl(settings.url, '/api');
  }

  private async api<T>(params: Record<string, string>, body?: FormData): Promise<T> {
    const qs = new URLSearchParams({ ...params, apikey: this.settings.apiKey ?? '', output: 'json' });
    const res = await send(this.fetchFn, `${this.endpoint}?${qs}`, body ? { method: 'POST', body } : {});
    if (res.status === 401 || res.status === 403) throw new Error('API key rejected');
    if (!res.ok) throw new Error(`SABnzbd returned HTTP ${res.status}`);
    const text = await res.text();
    let json: T & { status?: boolean; error?: string };
    try {
      json = JSON.parse(text);
    } catch {
      // Old versions answer errors in plain text, e.g. "error: API Key Incorrect".
      throw new Error(/api key/i.test(text) ? 'API key rejected' : text.trim() || 'SABnzbd returned an empty response');
    }
    if (json.status === false || json.error) {
      const msg = json.error ?? 'SABnzbd rejected the request';
      throw new Error(/api key/i.test(msg) ? 'API key rejected' : msg);
    }
    return json;
  }

  test(): Promise<TestResult> {
    return runTest(async () => {
      const { version } = await this.api<{ version: string }>({ mode: 'version' });
      await this.api({ mode: 'queue', limit: '1' }); // version doesn't need a key; this does
      return version;
    });
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const params: Record<string, string> = {};
    if (req.category) params.cat = req.category;
    if (req.paused) params.priority = '-2';
    let out: { nzo_ids?: string[] };
    if (req.nzbFile) {
      const form = new FormData();
      form.append('name', new Blob([new Uint8Array(req.nzbFile)], { type: 'application/x-nzb' }), req.name ?? 'release.nzb');
      out = await this.api({ ...params, mode: 'addfile' }, form);
    } else if (req.url) {
      out = await this.api({ ...params, mode: 'addurl', name: req.url, ...(req.name ? { nzbname: req.name } : {}) });
    } else {
      throw new Error('An NZB URL or file is required');
    }
    const id = out.nzo_ids?.[0];
    if (!id) throw new Error('SABnzbd did not accept the NZB');
    return { id };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const filter: Record<string, string> = category ? { cat: category } : {};
    const [{ queue }, { history }] = await Promise.all([
      this.api<{ queue: { slots: SabQueueSlot[] } }>({ mode: 'queue', ...filter }),
      this.api<{ history: { slots: SabHistorySlot[] } }>({ mode: 'history', limit: '100', ...filter }),
    ]);
    const queued = queue.slots.map((s): QueueItem => {
      const size = Math.round(Number(s.mb) * MB);
      const left = Math.round(Number(s.mbleft) * MB);
      const item: QueueItem = {
        id: s.nzo_id,
        name: s.filename,
        sizeBytes: size,
        downloadedBytes: Math.max(0, size - left),
        progress: clamp01(Number(s.percentage) / 100),
        state: queueState(s.status),
      };
      const eta = parseTimeLeft(s.timeleft);
      if (eta !== undefined && item.state === 'downloading') item.etaSeconds = eta;
      if (s.cat && s.cat !== '*') item.category = s.cat;
      return item;
    });
    const done = history.slots.map((s): QueueItem => {
      const item: QueueItem = {
        id: s.nzo_id,
        name: s.name,
        sizeBytes: s.bytes,
        downloadedBytes: s.bytes,
        progress: 1,
        state: historyState(s.status),
      };
      if (s.storage) item.savePath = s.storage;
      if (s.category && s.category !== '*') item.category = s.category;
      if (s.fail_message) item.errorMessage = s.fail_message;
      return item;
    });
    return [...queued, ...done];
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    const params = { name: 'delete', value: id, del_files: deleteData ? '1' : '0' };
    const out = await this.api<{ nzo_ids?: string[] }>({ mode: 'queue', ...params });
    if (out.nzo_ids?.includes(id)) return;
    await this.api({ mode: 'history', ...params });
  }

  async setThrottle(limited: boolean, limitKbps = 0): Promise<void> {
    const value = limited ? (limitKbps > 0 ? `${limitKbps}K` : '25') : '100';
    await this.api({ mode: 'config', name: 'speedlimit', value });
  }
}
