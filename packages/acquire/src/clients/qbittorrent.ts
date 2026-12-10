import { joinUrl, send, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';

interface QbTorrent {
  hash: string;
  name: string;
  size: number;
  completed?: number;
  progress: number;
  eta: number;
  state: string;
  save_path?: string;
  category?: string;
  ratio?: number;
  seeding_time?: number;
  num_seeds?: number;
}

const STATES: Record<string, QueueState> = {
  error: 'failed', missingFiles: 'failed',
  uploading: 'seeding', stalledUP: 'seeding', forcedUP: 'seeding',
  pausedUP: 'completed', stoppedUP: 'completed', queuedUP: 'completed',
  downloading: 'downloading', forcedDL: 'downloading', metaDL: 'downloading', forcedMetaDL: 'downloading',
  pausedDL: 'paused', stoppedDL: 'paused',
  stalledDL: 'stalled',
};

/** qBittorrent WebUI API v2 client (cookie session, re-login on 403). */
export class QBittorrentClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private cookie?: string;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
  }

  private url(path: string): string {
    return joinUrl(this.settings.url, `/api/v2/${path}`);
  }

  private async login(): Promise<void> {
    const body = new URLSearchParams({ username: this.settings.username ?? '', password: this.settings.password ?? '' });
    const res = await send(this.fetchFn, this.url('auth/login'), {
      method: 'POST',
      headers: { referer: new URL(this.settings.url).origin },
      body,
    });
    const text = (await res.text()).trim();
    if (res.status === 403) throw new Error('qBittorrent has temporarily banned this IP after too many failed logins');
    if (!res.ok) throw new Error(`qBittorrent returned HTTP ${res.status}`);
    if (text === 'Fails.') throw new Error('Wrong username or password');
    const sid = res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => /^(SID|QBT_SID_\d+)=/.test(c));
    // No cookie with "Ok." means auth is bypassed for this address (localhost/whitelist).
    this.cookie = sid ?? '';
  }

  private async call(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    if (this.cookie === undefined) await this.login();
    const headers = { ...(init.headers as Record<string, string>), ...(this.cookie ? { cookie: this.cookie } : {}) };
    const res = await send(this.fetchFn, this.url(path), { ...init, headers });
    if (res.status === 403 && retry) {
      this.cookie = undefined;
      return this.call(path, init, false);
    }
    if (res.status === 403) throw new Error('Wrong username or password');
    if (!res.ok) throw new Error(`qBittorrent returned HTTP ${res.status}`);
    return res;
  }

  test(): Promise<TestResult> {
    return runTest(async () => (await (await this.call('app/version')).text()).trim());
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const form = new FormData();
    if (src.kind === 'magnet') form.append('urls', src.uri);
    else form.append('torrents', new Blob([new Uint8Array(src.data)], { type: 'application/x-bittorrent' }), `${src.hash}.torrent`);
    if (req.category) form.append('category', req.category);
    if (req.savePath) form.append('savepath', req.savePath);
    if (req.paused) {
      form.append('paused', 'true');
      form.append('stopped', 'true');
    }
    const text = (await (await this.call('torrents/add', { method: 'POST', body: form })).text()).trim();
    if (text === 'Fails.') throw new Error('qBittorrent rejected the torrent');
    return { id: src.hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const qs = category ? `?${new URLSearchParams({ category })}` : '';
    const torrents = (await (await this.call(`torrents/info${qs}`)).json()) as QbTorrent[];
    return torrents.map((t) => {
      const item: QueueItem = {
        id: t.hash.toLowerCase(),
        name: t.name,
        sizeBytes: t.size,
        downloadedBytes: t.completed ?? Math.round(t.size * t.progress),
        progress: clamp01(t.progress),
        state: STATES[t.state] ?? 'queued',
      };
      if (t.eta >= 0 && t.eta < 8640000) item.etaSeconds = t.eta;
      if (t.save_path) item.savePath = t.save_path;
      if (t.category) item.category = t.category;
      if (t.ratio !== undefined) item.ratio = t.ratio;
      if (t.seeding_time !== undefined && t.seeding_time >= 0) item.seedingSeconds = t.seeding_time;
      if (item.state === 'failed') item.errorMessage = t.state === 'missingFiles' ? 'Files are missing' : 'qBittorrent reported an error';
      return item;
    });
  }

  async trackers(id: string): Promise<{ url: string; working: boolean; message?: string }[]> {
    const rows = (await (await this.call(`torrents/trackers?${new URLSearchParams({ hash: id })}`)).json()) as { url: string; status: number; msg?: string }[];
    // qBittorrent statuses: 0 = disabled (DHT/PeX/LSD), 1 = not contacted, 2 = working, 3 = updating, 4 = not working
    return rows
      .filter((r) => /^https?:|^udp:/i.test(r.url))
      .map((r) => ({ url: r.url, working: r.status === 2 || r.status === 3 || r.status === 1, message: r.msg?.trim() || undefined }));
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    const body = new URLSearchParams({ hashes: id, deleteFiles: String(deleteData) });
    await this.call('torrents/delete', { method: 'POST', body });
  }

  async setThrottle(limited: boolean, limitKbps = 0): Promise<void> {
    if (limitKbps > 0) {
      await this.call('transfer/setDownloadLimit', {
        method: 'POST',
        body: new URLSearchParams({ limit: String(limited ? limitKbps * 1024 : 0) }),
      });
      return;
    }
    const mode = Number((await (await this.call('transfer/speedLimitsMode')).text()).trim());
    if ((mode === 1) !== limited) {
      await this.call('transfer/toggleSpeedLimitsMode', { method: 'POST' });
    }
  }
}
