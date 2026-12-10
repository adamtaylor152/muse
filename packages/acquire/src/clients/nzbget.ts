import { basicAuth, joinUrl, send, toBase64, type FetchFn } from '../http.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type QueueItem, type QueueState, type TestResult } from '../types.ts';

interface NgGroup {
  NZBID: number;
  NZBName: string;
  Category?: string;
  FileSizeLo: number;
  FileSizeHi: number;
  RemainingSizeLo: number;
  RemainingSizeHi: number;
  PausedSizeLo?: number;
  PausedSizeHi?: number;
  Status: string;
  DestDir?: string;
}

interface NgHistory {
  NZBID: number;
  Name: string;
  Category?: string;
  FileSizeLo: number;
  FileSizeHi: number;
  Status: string;
  DestDir?: string;
  Kind?: string;
}

const big = (lo: number, hi: number): number => hi * 2 ** 32 + (lo >>> 0);

function groupState(g: NgGroup): QueueState {
  if (g.Status === 'PAUSED') return 'paused';
  if (g.Status === 'QUEUED') return 'queued';
  return 'downloading'; // DOWNLOADING, FETCHING and post-processing (PP_*, UNPACKING, MOVING, ...)
}

/** NZBGet JSON-RPC client (basic auth). */
export class NzbgetClient implements DownloadClient {
  readonly protocol = 'usenet';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    this.endpoint = joinUrl(settings.url, '/jsonrpc');
  }

  private async rpc<T>(method: string, params: unknown[] = []): Promise<T> {
    const res = await send(this.fetchFn, this.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...basicAuth(this.settings.username, this.settings.password) },
      body: JSON.stringify({ method, params, id: 1 }),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Wrong username or password');
    if (!res.ok) throw new Error(`NZBGet returned HTTP ${res.status}`);
    const body = (await res.json()) as { result: T; error?: { message?: string } | null };
    if (body.error) throw new Error(body.error.message ?? 'NZBGet rejected the request');
    return body.result;
  }

  test(): Promise<TestResult> {
    return runTest(() => this.rpc<string>('version'));
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const content = req.nzbFile ? toBase64(req.nzbFile) : req.url;
    if (!content) throw new Error('An NZB URL or file is required');
    const filename = req.name ?? (req.nzbFile ? 'release.nzb' : '');
    // append(NZBFilename, Content, Category, Priority, AddToTop, AddPaused, DupeKey, DupeScore, DupeMode, PPParameters)
    const id = await this.rpc<number>('append', [filename, content, req.category ?? '', 0, false, Boolean(req.paused), '', 0, 'SCORE', []]);
    if (!(id > 0)) throw new Error('NZBGet did not accept the NZB');
    return { id: String(id) };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const [groups, history] = await Promise.all([this.rpc<NgGroup[]>('listgroups', [0]), this.rpc<NgHistory[]>('history', [false])]);
    const queued = groups.map((g): QueueItem => {
      const size = big(g.FileSizeLo, g.FileSizeHi);
      const left = big(g.RemainingSizeLo, g.RemainingSizeHi);
      const item: QueueItem = {
        id: String(g.NZBID),
        name: g.NZBName,
        sizeBytes: size,
        downloadedBytes: Math.max(0, size - left),
        progress: clamp01(size > 0 ? (size - left) / size : 0),
        state: groupState(g),
      };
      if (g.Category) item.category = g.Category;
      if (g.DestDir) item.savePath = g.DestDir;
      return item;
    });
    const done = history
      .filter((h) => (h.Kind ?? 'NZB') === 'NZB' && !h.Status.startsWith('DELETED'))
      .map((h): QueueItem => {
        const size = big(h.FileSizeLo, h.FileSizeHi);
        const failed = h.Status.startsWith('FAILURE');
        const item: QueueItem = {
          id: String(h.NZBID),
          name: h.Name,
          sizeBytes: size,
          downloadedBytes: size,
          progress: 1,
          state: failed ? 'failed' : 'completed',
        };
        if (h.Category) item.category = h.Category;
        if (h.DestDir) item.savePath = h.DestDir;
        if (!h.Status.startsWith('SUCCESS')) item.errorMessage = `NZBGet reported ${h.Status}`;
        return item;
      });
    const all = [...queued, ...done];
    return category ? all.filter((i) => i.category === category) : all;
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    const ids = [Number(id)];
    const inQueue = (await this.rpc<NgGroup[]>('listgroups', [0])).some((g) => g.NZBID === ids[0]);
    const command = inQueue ? (deleteData ? 'GroupFinalDelete' : 'GroupDelete') : deleteData ? 'HistoryFinalDelete' : 'HistoryDelete';
    if (!(await this.rpc<boolean>('editqueue', [command, '', ids]))) throw new Error('NZBGet could not remove the download');
  }

  async setThrottle(limited: boolean, limitKbps = 0): Promise<void> {
    await this.rpc('rate', [limited ? (limitKbps > 0 ? limitKbps : 2000) : 0]);
  }
}
