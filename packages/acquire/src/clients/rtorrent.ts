import { basicAuth, send, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';
import { decodeResponse, encodeCall, type XmlRpcValue } from '../xmlrpc.ts';

const FIELDS = ['d.hash=', 'd.name=', 'd.size_bytes=', 'd.completed_bytes=', 'd.down.rate=', 'd.is_open=', 'd.is_active=', 'd.complete=', 'd.directory=', 'd.custom1=', 'd.ratio=', 'd.message=', 'd.peers_accounted=', 'd.hashing=', 'd.timestamp.finished='];

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** rTorrent XML-RPC client (SCGI exposed over HTTP, e.g. ruTorrent's /RPC2). */
export class RTorrentClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    const u = new URL(settings.url);
    if (u.pathname === '/' || u.pathname === '') u.pathname = '/RPC2';
    this.endpoint = u.toString();
  }

  private async call(method: string, ...params: XmlRpcValue[]): Promise<XmlRpcValue> {
    const res = await send(this.fetchFn, this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'text/xml', ...basicAuth(this.settings.username, this.settings.password) },
      body: encodeCall(method, params),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Wrong username or password');
    if (!res.ok) throw new Error(`rTorrent returned HTTP ${res.status}`);
    return decodeResponse(await res.text());
  }

  test(): Promise<TestResult> {
    return runTest(async () => String(await this.call('system.client_version')));
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const commands: string[] = [];
    if (req.category) commands.push(`d.custom1.set=${encodeURIComponent(req.category)}`);
    if (req.savePath) commands.push(`d.directory.set="${req.savePath.replace(/"/g, '')}"`);
    if (src.kind === 'magnet') await this.call(req.paused ? 'load.normal' : 'load.start', '', src.uri, ...commands);
    else await this.call(req.paused ? 'load.raw' : 'load.raw_start', '', src.data, ...commands);
    return { id: src.hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const rows = (await this.call('d.multicall2', '', 'main', ...FIELDS)) as XmlRpcValue[][];
    const nowSec = Math.floor(Date.now() / 1000);
    const items = rows.map(([hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers, hashing, finishedAt]) => {
      const sizeBytes = Number(size);
      const downloaded = Number(done);
      const downRate = Number(rate);
      let state: QueueState;
      if (Number(hashing) > 0) state = 'queued';
      else if (Number(complete) === 1) state = Number(active) === 1 ? 'seeding' : 'completed';
      else if (Number(open) !== 1 || Number(active) !== 1) state = 'paused';
      else state = downRate === 0 && Number(peers) === 0 ? 'stalled' : 'downloading';
      const item: QueueItem = {
        id: String(hash).toLowerCase(),
        name: String(name),
        sizeBytes,
        downloadedBytes: downloaded,
        progress: clamp01(sizeBytes > 0 ? downloaded / sizeBytes : 0),
        state,
        ratio: Number(ratio) / 1000,
      };
      if (downRate > 0 && sizeBytes > downloaded) item.etaSeconds = Math.round((sizeBytes - downloaded) / downRate);
      if (dir) item.savePath = String(dir);
      if (label) item.category = safeDecode(String(label));
      if (message) item.errorMessage = String(message);
      const finishedSec = finishedAt !== undefined ? Number(finishedAt) : 0;
      if (Number(complete) === 1 && Number.isFinite(finishedSec) && finishedSec > 0) {
        item.seedingSeconds = Math.max(0, nowSec - finishedSec);
      }
      return item;
    });
    return category ? items.filter((i) => i.category === category) : items;
  }

  /** rTorrent can't delete files itself; with deleteData the files stay and must be removed by the caller. */
  async remove(id: string, _deleteData: boolean): Promise<void> {
    await this.call('d.erase', id.toUpperCase());
  }
}
