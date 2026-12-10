import { joinUrl, send, toBase64, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';

interface DeTorrent {
  name: string;
  total_size: number;
  total_done: number;
  progress: number;
  eta: number;
  state: string;
  save_path?: string;
  label?: string;
  ratio?: number;
  seeding_time?: number;
  message?: string;
  num_seeds?: number;
  download_payload_rate?: number;
}

const FIELDS = ['name', 'total_size', 'total_done', 'progress', 'eta', 'state', 'save_path', 'label', 'ratio', 'seeding_time', 'message', 'num_seeds', 'download_payload_rate'];

function state(t: DeTorrent): QueueState {
  switch (t.state) {
    case 'Error': return 'failed';
    case 'Seeding': return 'seeding';
    case 'Paused': return t.progress >= 100 ? 'completed' : 'paused';
    case 'Downloading': return !t.num_seeds && !t.download_payload_rate ? 'stalled' : 'downloading';
    default: return 'queued';
  }
}

class RpcError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

/** Deluge Web UI JSON-RPC client (password login, session cookie, auto-connect to the first daemon). */
export class DelugeClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private cookie?: string;
  private nextId = 1;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    this.endpoint = joinUrl(settings.url, '/json');
  }

  private async raw<T>(method: string, params: unknown[]): Promise<T> {
    const res = await send(this.fetchFn, this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: JSON.stringify({ method, params, id: this.nextId++ }),
    });
    if (!res.ok) throw new Error(`Deluge returned HTTP ${res.status}`);
    const sid = res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith('_session_id='));
    if (sid) this.cookie = sid;
    const body = (await res.json()) as { result: T; error: { message: string; code: number } | null };
    if (body.error) throw new RpcError(body.error.message, body.error.code);
    return body.result;
  }

  private async login(): Promise<void> {
    this.cookie = undefined;
    const ok = await this.raw<boolean>('auth.login', [this.settings.password ?? '']);
    if (!ok) throw new Error('Wrong username or password');
    if (await this.raw<boolean>('web.connected', [])) return;
    const hosts = await this.raw<[string, ...unknown[]][]>('web.get_hosts', []);
    const host = hosts[0];
    if (!host) throw new Error('Deluge web UI has no daemon configured');
    await this.raw('web.connect', [host[0]]);
  }

  private async call<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.cookie) await this.login();
    try {
      return await this.raw<T>(method, params);
    } catch (e) {
      if (!(e instanceof RpcError) || e.code !== 1) throw e; // 1 = not authenticated
      await this.login();
      return this.raw<T>(method, params);
    }
  }

  test(): Promise<TestResult> {
    return runTest(async () => {
      await this.login();
      return this.raw<string>('daemon.info', []);
    });
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const options: Record<string, unknown> = { add_paused: Boolean(req.paused) };
    if (req.savePath) options.download_location = req.savePath;
    const id = src.kind === 'magnet'
      ? await this.call<string | null>('core.add_torrent_magnet', [src.uri, options])
      : await this.call<string | null>('core.add_torrent_file', [`${src.hash}.torrent`, toBase64(src.data), options]);
    const hash = (id ?? src.hash).toLowerCase();
    if (req.category) {
      // Requires Deluge's Label plugin; "label already exists" errors are expected.
      await this.call('label.add', [req.category.toLowerCase()]).catch(() => undefined);
      await this.call('label.set_torrent', [hash, req.category.toLowerCase()]);
    }
    return { id: hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const filter = category ? { label: category.toLowerCase() } : {};
    const ui = await this.call<{ torrents: Record<string, DeTorrent> | null }>('web.update_ui', [FIELDS, filter]);
    return Object.entries(ui.torrents ?? {}).map(([hash, t]) => {
      const item: QueueItem = {
        id: hash.toLowerCase(),
        name: t.name,
        sizeBytes: t.total_size,
        downloadedBytes: t.total_done,
        progress: clamp01(t.progress / 100),
        state: state(t),
      };
      if (t.eta > 0) item.etaSeconds = t.eta;
      if (t.save_path) item.savePath = t.save_path;
      if (t.label) item.category = t.label;
      if (t.ratio !== undefined && t.ratio >= 0) item.ratio = t.ratio;
      if (t.seeding_time !== undefined && Number.isFinite(t.seeding_time) && t.seeding_time >= 0) item.seedingSeconds = t.seeding_time;
      if (t.state === 'Error' && t.message) item.errorMessage = t.message;
      return item;
    });
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    await this.call('core.remove_torrent', [id, deleteData]);
  }
}
