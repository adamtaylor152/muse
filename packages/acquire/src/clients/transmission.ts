import { basicAuth, joinUrl, send, toBase64, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';

interface TrTorrent {
  hashString: string;
  name: string;
  sizeWhenDone: number;
  leftUntilDone: number;
  percentDone: number;
  eta: number;
  status: number;
  downloadDir?: string;
  labels?: string[];
  uploadRatio?: number;
  secondsSeeding?: number;
  error?: number;
  errorString?: string;
  peersSendingToUs?: number;
  rateDownload?: number;
}

const FIELDS = ['hashString', 'name', 'sizeWhenDone', 'leftUntilDone', 'percentDone', 'eta', 'status', 'downloadDir', 'labels', 'uploadRatio', 'secondsSeeding', 'error', 'errorString', 'peersSendingToUs', 'rateDownload'];

function state(t: TrTorrent): QueueState {
  if (t.error === 3) return 'failed'; // 1-2 are tracker warnings/errors, 3 is a local error
  switch (t.status) {
    case 0: return t.percentDone >= 1 ? 'completed' : 'paused';
    case 4: return !t.peersSendingToUs && !t.rateDownload ? 'stalled' : 'downloading';
    case 5: case 6: return 'seeding';
    default: return 'queued';
  }
}

/** Transmission RPC client (handles the X-Transmission-Session-Id 409 handshake). */
export class TransmissionClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private sessionId = '';

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    const path = new URL(settings.url).pathname;
    this.endpoint = path === '/' || path === '' ? joinUrl(settings.url, '/transmission/rpc') : settings.url;
  }

  private async rpc<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await send(this.fetchFn, this.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-transmission-session-id': this.sessionId,
          ...basicAuth(this.settings.username, this.settings.password),
        },
        body: JSON.stringify({ method, arguments: args }),
      });
      if (res.status === 409) {
        this.sessionId = res.headers.get('x-transmission-session-id') ?? '';
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new Error('Wrong username or password');
      if (!res.ok) throw new Error(`Transmission returned HTTP ${res.status}`);
      const body = (await res.json()) as { result: string; arguments?: T };
      if (body.result !== 'success') throw new Error(`Transmission: ${body.result}`);
      return body.arguments as T;
    }
    throw new Error('Transmission kept rejecting the session id');
  }

  test(): Promise<TestResult> {
    return runTest(async () => (await this.rpc<{ version?: string }>('session-get', { fields: ['version'] })).version);
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const args: Record<string, unknown> = src.kind === 'magnet' ? { filename: src.uri } : { metainfo: toBase64(src.data) };
    if (req.savePath) args['download-dir'] = req.savePath;
    if (req.paused) args.paused = true;
    if (req.category) args.labels = [req.category];
    const out = await this.rpc<Record<string, { hashString?: string } | undefined>>('torrent-add', args);
    const added = out['torrent-added'] ?? out['torrent-duplicate'];
    return { id: (added?.hashString ?? src.hash).toLowerCase() };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const { torrents } = await this.rpc<{ torrents: TrTorrent[] }>('torrent-get', { fields: FIELDS });
    return torrents
      .filter((t) => !category || t.labels?.includes(category))
      .map((t) => {
        const item: QueueItem = {
          id: t.hashString.toLowerCase(),
          name: t.name,
          sizeBytes: t.sizeWhenDone,
          downloadedBytes: Math.max(0, t.sizeWhenDone - t.leftUntilDone),
          progress: clamp01(t.percentDone),
          state: state(t),
        };
        if (t.eta >= 0) item.etaSeconds = t.eta;
        if (t.downloadDir) item.savePath = t.downloadDir;
        const label = category ?? t.labels?.[0];
        if (label) item.category = label;
        if (t.uploadRatio !== undefined && t.uploadRatio >= 0) item.ratio = t.uploadRatio;
        if (t.secondsSeeding !== undefined && t.secondsSeeding >= 0) item.seedingSeconds = t.secondsSeeding;
        if (t.error === 1 || t.error === 2) item.trackerError = t.errorString || 'Tracker warning/error';
        if (t.error && t.errorString) item.errorMessage = t.errorString;
        return item;
      });
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    await this.rpc('torrent-remove', { ids: [id], 'delete-local-data': deleteData });
  }

  async setThrottle(limited: boolean, limitKbps = 0): Promise<void> {
    if (limitKbps > 0) {
      await this.rpc('session-set', { 'speed-limit-down': limitKbps, 'speed-limit-down-enabled': limited });
    } else {
      await this.rpc('session-set', { 'alt-speed-enabled': limited, 'speed-limit-down-enabled': false });
    }
  }
}
