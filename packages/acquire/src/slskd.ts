import { expectOk, send, type FetchFn } from './http.ts';
import { clamp01, runTest, type AddRequest, type ClientSettings, type DownloadClient, type IndexerRelease, type QueueItem, type QueueState, type TestResult } from './types.ts';
import type { IndexerCaps, SearchQuery } from './indexers/newznab.ts';

// slskd (Soulseek daemon) REST API client — acts as both a music indexer (searching Soulseek peers)
// and a download client (enqueuing and tracking peer file transfers).

const AUDIO_EXT = /\.(flac|alac|wav|aiff|m4a|mp3|ogg|opus|wv|ape)$/i;

export interface SlskdOptions {
  url: string;
  apiKey?: string;
  name?: string;
  fetch?: FetchFn;
  /** Maximum milliseconds to wait for peer search results (default 4500). */
  searchWaitMs?: number;
}

type RawSlskdFile = {
  filename: string;
  size: number;
  bitRate?: number;
  bitDepth?: number;
  sampleRate?: number;
  length?: number;
};

type RawSlskdResponse = {
  username: string;
  fileCount: number;
  hasFreeUploadSlot?: boolean;
  uploadSpeed?: number;
  queueLength?: number;
  files?: RawSlskdFile[];
};

type RawSlskdSearch = {
  id: string;
  state?: string;
  isComplete?: boolean;
  responses?: RawSlskdResponse[];
};

type RawTransferFile = {
  id?: string;
  username?: string;
  filename: string;
  size: number;
  bytesTransferred?: number;
  percentComplete?: number;
  state?: string;
  exception?: string | null;
};

type RawTransferDir = {
  directory: string;
  files?: RawTransferFile[];
};

type RawTransferUser = {
  username: string;
  directories?: RawTransferDir[];
};

const baseName = (p: string) => p.replace(/^.*[/\\]/, '');
const dirName = (p: string) => {
  const norm = p.replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : '';
};

function formatTag(files: RawSlskdFile[]): string {
  const f = files[0];
  if (!f) return '';
  const ext = baseName(f.filename).split('.').pop()?.toLowerCase() ?? '';
  if (ext === 'flac') return f.bitDepth && f.bitDepth >= 24 ? 'FLAC 24bit' : 'FLAC';
  if (ext === 'alac') return 'ALAC';
  if (ext === 'wav') return 'WAV';
  if (ext === 'opus') return 'Opus';
  if (ext === 'ogg') return 'OGG';
  if (ext === 'm4a') return 'AAC';
  if (ext === 'mp3') return f.bitRate ? `MP3 ${f.bitRate}` : 'MP3';
  return ext.toUpperCase();
}

export function encodeSlskdUrl(username: string, files: { filename: string; size: number }[]): string {
  const payload = Buffer.from(JSON.stringify(files), 'utf8').toString('base64url');
  return `slskd://${encodeURIComponent(username)}?f=${payload}`;
}

export function decodeSlskdUrl(url: string): { username: string; files: { filename: string; size: number }[] } | null {
  if (!url.startsWith('slskd://')) return null;
  try {
    const u = new URL(url);
    const username = decodeURIComponent(u.hostname || u.pathname.replace(/^\/+/, ''));
    const raw = u.searchParams.get('f');
    if (!username || !raw) return null;
    const files = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { filename: string; size: number }[];
    if (!Array.isArray(files) || !files.length) return null;
    return { username, files };
  } catch {
    return null;
  }
}

function slskdHeaders(apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
  if (apiKey) h['x-api-key'] = apiKey;
  return h;
}

async function slskdJson<T>(fetchFn: FetchFn, url: string, init: RequestInit): Promise<T> {
  const res = await send(fetchFn, url, init);
  expectOk(res, 'slskd');
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}

export class SlskdIndexer {
  readonly protocol = 'soulseek' as const;
  readonly name: string;
  readonly #base: string;
  readonly #apiKey?: string;
  readonly #fetch: FetchFn;
  readonly #waitMs: number;
  lastLatencyMs?: number;

  constructor(opts: SlskdOptions) {
    this.#base = opts.url.replace(/\/+$/, '');
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? fetch;
    this.#waitMs = opts.searchWaitMs ?? 4500;
    this.name = opts.name || new URL(this.#base).hostname;
  }

  async test(): Promise<TestResult> {
    return runTest(async () => {
      const data = await slskdJson<{ version?: { full?: string; current?: string } }>(
        this.#fetch,
        `${this.#base}/api/v0/application`,
        { headers: slskdHeaders(this.#apiKey) },
      );
      return data.version?.full ?? data.version?.current ?? 'slskd';
    });
  }

  async caps(_refresh = false): Promise<IndexerCaps> {
    const r = await this.test();
    if (!r.ok) throw new Error(r.error);
    return {
      modes: {
        search: { available: true, supportedParams: ['q'] },
        music: { available: true, supportedParams: ['q', 'artist', 'album'] },
        movie: { available: false, supportedParams: [] },
        tvsearch: { available: false, supportedParams: [] },
      },
      categories: [{ id: 3000, name: 'Audio', subcategories: [] }],
    };
  }

  /** Soulseek has no passive RSS feed; returns empty so rss-sync skips it cleanly. */
  async rss(): Promise<IndexerRelease[]> {
    return [];
  }

  async search(q: SearchQuery): Promise<IndexerRelease[]> {
    if (q.type === 'movie' || q.type === 'tvsearch') return [];
    const term = (q.q || [q.artist, q.album].filter(Boolean).join(' ')).trim();
    if (!term) return [];

    const started = Date.now();
    const headers = slskdHeaders(this.#apiKey);
    const search = await slskdJson<RawSlskdSearch>(this.#fetch, `${this.#base}/api/v0/searches`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ searchText: term, filterResponses: true, searchTimeout: Math.min(this.#waitMs, 10000) }),
    });
    if (!search.id) return [];

    let responses: RawSlskdResponse[] = search.responses ?? [];
    const deadline = Date.now() + this.#waitMs;
    while (!search.isComplete && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(400, Math.max(50, deadline - Date.now()))));
      const cur = await slskdJson<RawSlskdSearch>(
        this.#fetch,
        `${this.#base}/api/v0/searches/${encodeURIComponent(search.id)}?includeResponses=true`,
        { headers },
      ).catch(() => null);
      if (!cur) break;
      responses = cur.responses ?? responses;
      if (cur.isComplete || (responses.length >= 15 && Date.now() - started > 1200)) break;
    }
    this.lastLatencyMs = Date.now() - started;
    void send(this.#fetch, `${this.#base}/api/v0/searches/${encodeURIComponent(search.id)}`, { method: 'DELETE', headers }).catch(() => undefined);

    const releases: IndexerRelease[] = [];
    const isAlbumSearch = Boolean(q.album);

    for (const peer of responses) {
      const audio = (peer.files ?? []).filter((f) => AUDIO_EXT.test(f.filename) && f.size > 0);
      if (!audio.length) continue;
      if (isAlbumSearch) {
        const byDir = new Map<string, RawSlskdFile[]>();
        for (const f of audio) {
          const d = dirName(f.filename) || 'root';
          const list = byDir.get(d) ?? [];
          list.push(f);
          byDir.set(d, list);
        }
        for (const [dir, files] of byDir) {
          const folderLabel = baseName(dir) || term;
          const fmt = formatTag(files);
          const totalBytes = files.reduce((s, f) => s + f.size, 0);
          releases.push({
            guid: `slskd:${peer.username}:${dir}`,
            title: `${folderLabel} [${fmt}] (${files.length} tracks · @${peer.username})`,
            downloadUrl: encodeSlskdUrl(peer.username, files.map((f) => ({ filename: f.filename, size: f.size }))),
            sizeBytes: totalBytes,
            protocol: 'soulseek',
            seeders: peer.hasFreeUploadSlot ? 10 : 1,
            peers: peer.queueLength ?? 0,
            categories: [3000],
            indexer: this.name,
            flags: peer.hasFreeUploadSlot ? ['free-slot'] : [],
          });
        }
      } else {
        for (const f of audio.slice(0, 3)) {
          const fileStem = baseName(f.filename).replace(AUDIO_EXT, '');
          const fmt = formatTag([f]);
          const parent = baseName(dirName(f.filename));
          const label = parent && !fileStem.toLowerCase().includes((q.artist ?? '').toLowerCase())
            ? `${parent} - ${fileStem}`
            : fileStem;
          releases.push({
            guid: `slskd:${peer.username}:${f.filename}`,
            title: `${label} [${fmt}] (@${peer.username})`,
            downloadUrl: encodeSlskdUrl(peer.username, [{ filename: f.filename, size: f.size }]),
            sizeBytes: f.size,
            protocol: 'soulseek',
            seeders: peer.hasFreeUploadSlot ? 10 : 1,
            peers: peer.queueLength ?? 0,
            categories: [3000],
            indexer: this.name,
            flags: peer.hasFreeUploadSlot ? ['free-slot'] : [],
          });
        }
      }
      if (releases.length >= 60) break;
    }
    return releases;
  }
}

function mapSlskdState(raw = ''): QueueState {
  const s = raw.toLowerCase();
  if (s.includes('succeeded') || s.includes('completed')) return 'completed';
  if (s.includes('errored') || s.includes('rejected') || s.includes('cancelled') || s.includes('aborted') || s.includes('timedout')) return 'failed';
  if (s.includes('inprogress') || s.includes('initializing')) return 'downloading';
  if (s.includes('queued')) return 'queued';
  return 'queued';
}

export class SlskdClient implements DownloadClient {
  readonly protocol = 'soulseek' as const;
  readonly #base: string;
  readonly #apiKey?: string;
  readonly #fetch: FetchFn;

  constructor(s: ClientSettings) {
    this.#base = s.url.replace(/\/+$/, '');
    this.#apiKey = s.apiKey;
    this.#fetch = s.fetch ?? fetch;
  }

  async test(): Promise<TestResult> {
    return runTest(async () => {
      const data = await slskdJson<{ version?: { full?: string; current?: string } }>(
        this.#fetch,
        `${this.#base}/api/v0/application`,
        { headers: slskdHeaders(this.#apiKey) },
      );
      return data.version?.full ?? data.version?.current ?? 'slskd';
    });
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const parsed = req.url ? decodeSlskdUrl(req.url) : null;
    if (!parsed) throw new Error('Expected a Soulseek (slskd://) release link');
    const res = await send(this.#fetch, `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(parsed.username)}`, {
      method: 'POST',
      headers: slskdHeaders(this.#apiKey),
      body: JSON.stringify(parsed.files),
    });
    expectOk(res, 'slskd');
    const key = parsed.files.length === 1 ? parsed.files[0]!.filename : dirName(parsed.files[0]!.filename) || parsed.files[0]!.filename;
    return { id: `${parsed.username}::${key}` };
  }

  async list(): Promise<QueueItem[]> {
    const users = await slskdJson<RawTransferUser[]>(this.#fetch, `${this.#base}/api/v0/transfers/downloads`, { headers: slskdHeaders(this.#apiKey) });
    const items: QueueItem[] = [];
    for (const u of Array.isArray(users) ? users : []) {
      for (const dir of u.directories ?? []) {
        const files = dir.files ?? [];
        if (!files.length) continue;
        const sizeBytes = files.reduce((s, f) => s + (f.size || 0), 0);
        const downloadedBytes = files.reduce((s, f) => s + (f.bytesTransferred || 0), 0);
        const states = files.map((f) => mapSlskdState(f.state));
        const state: QueueState = states.every((x) => x === 'completed') ? 'completed'
          : states.some((x) => x === 'failed') ? 'failed'
          : states.some((x) => x === 'downloading') ? 'downloading'
          : 'queued';
        const key = files.length === 1 ? files[0]!.filename : dir.directory;
        const name = files.length === 1 ? baseName(files[0]!.filename) : baseName(dir.directory);
        items.push({
          id: `${u.username}::${key}`,
          name: name || key,
          sizeBytes,
          downloadedBytes,
          progress: sizeBytes > 0 ? clamp01(downloadedBytes / sizeBytes) : state === 'completed' ? 1 : 0,
          state,
          savePath: dir.directory,
          errorMessage: files.find((f) => f.exception)?.exception ?? undefined,
        });
      }
    }
    return items;
  }

  async remove(id: string): Promise<void> {
    const sep = id.indexOf('::');
    if (sep < 0) return;
    const username = id.slice(0, sep);
    const target = id.slice(sep + 2);
    const user = await slskdJson<RawTransferUser>(
      this.#fetch,
      `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(username)}`,
      { headers: slskdHeaders(this.#apiKey) },
    ).catch(() => null);
    if (!user) return;
    for (const dir of user.directories ?? []) {
      for (const f of dir.files ?? []) {
        if (f.id && (f.filename === target || dir.directory === target)) {
          await send(
            this.#fetch,
            `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(f.id)}?remove=true`,
            { method: 'DELETE', headers: slskdHeaders(this.#apiKey) },
          ).catch(() => undefined);
        }
      }
    }
  }
}
