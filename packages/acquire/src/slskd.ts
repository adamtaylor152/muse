import { expectOk, joinRemotePath, send, type FetchFn } from './http.ts';
import {
  clamp01,
  runTest,
  type AddRequest,
  type ClientDiagnostic,
  type ClientInfo,
  type ClientSettings,
  type DownloadClient,
  type IndexerRelease,
  type QueueItem,
  type QueueState,
  type TestResult,
} from './types.ts';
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

const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
const baseName = (p: string) => normPath(p).replace(/^.*\//, '');
const dirName = (p: string) => {
  const norm = normPath(p);
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : idx === 0 ? '/' : '';
};

const normText = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const GENERIC_DIR = /^(music|audio|flac|mp3|lossless|albums?|tracks?|songs?|downloads?|shared|complete|media|library|soulseek|slsk|users?|home|mnt|data|share|public|@@[^/]+|[a-z]:)$/i;
const DISC_DIR = /^(cd|disc|disk)\s*\d+$/i;

/**
 * Extracts meaningful artist/album path segments from a peer's directory path without injecting unverified metadata.
 * Preserves parent and grandparent segments (skipping disc subfolders and generic root folders) plus any earlier
 * path segment that explicitly matches `hintArtist`.
 */
function peerPathSegments(dir: string, hintArtist?: string): string[] {
  const raw = normPath(dir).split('/').filter(Boolean);
  const picked: string[] = [];
  for (let i = raw.length - 1; i >= 0 && picked.length < 2; i--) {
    const seg = raw[i]!;
    if (DISC_DIR.test(seg)) continue;
    if (GENERIC_DIR.test(seg)) {
      if (picked.length > 0) break;
      continue;
    }
    picked.unshift(seg);
  }
  const normHint = hintArtist ? normText(hintArtist) : '';
  if (normHint && !picked.some((s) => normText(s).includes(normHint))) {
    const verified = raw.find((s) => !GENERIC_DIR.test(s) && !DISC_DIR.test(s) && normText(s).includes(normHint));
    if (verified) picked.unshift(verified);
  }
  const deduped: string[] = [];
  for (const seg of picked) {
    const ns = normText(seg);
    if (!ns) continue;
    if (deduped.some((prev) => normText(prev).includes(ns))) continue;
    while (deduped.length && ns.includes(normText(deduped[deduped.length - 1]!))) deduped.pop();
    deduped.push(seg);
  }
  return deduped;
}

function peerAlbumLabel(dir: string, fallbackFile: string, hintArtist?: string): string {
  const segs = peerPathSegments(dir, hintArtist);
  if (segs.length) return segs.join(' - ');
  return baseName(dir) || baseName(fallbackFile).replace(AUDIO_EXT, '');
}

function peerTrackLabel(filename: string, hintArtist?: string): string {
  const fileStem = baseName(filename).replace(AUDIO_EXT, '');
  const stemNorm = normText(fileStem);
  const segs = peerPathSegments(dirName(filename), hintArtist).filter((s) => {
    const ns = normText(s);
    return Boolean(ns) && !stemNorm.includes(ns);
  });
  return segs.length ? `${segs.join(' - ')} - ${fileStem}` : fileStem;
}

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
    const rawFiles = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(rawFiles) || !rawFiles.length) return null;
    const files: { filename: string; size: number }[] = [];
    for (const entry of rawFiles) {
      if (!entry || typeof entry !== 'object') return null;
      const { filename, size } = entry as { filename?: unknown; size?: unknown };
      if (typeof filename !== 'string' || !filename.trim() || typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
        return null;
      }
      files.push({ filename, size });
    }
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

async function readTextBounded(res: Response, signal?: AbortSignal | null): Promise<string> {
  if (!signal) return res.text();
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  return new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    res.text().then(
      (text) => {
        signal.removeEventListener('abort', onAbort);
        resolve(text);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function slskdJson<T>(fetchFn: FetchFn, url: string, init: RequestInit): Promise<T> {
  const res = await send(fetchFn, url, init);
  expectOk(res, 'slskd');
  const text = await readTextBounded(res, init.signal);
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
    try {
      const deadline = Date.now() + this.#waitMs;
      let polls = 0;
      while (!search.isComplete) {
        const remBeforeSleep = deadline - Date.now();
        if (remBeforeSleep <= 0 || (remBeforeSleep < 15 && polls > 0)) break;
        const sleepMs = Math.min(400, Math.floor(remBeforeSleep / 2));
        if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const pollCtrl = new AbortController();
        const pollTimer = setTimeout(
          () => pollCtrl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
          remaining,
        );
        let cur: RawSlskdSearch;
        try {
          cur = await slskdJson<RawSlskdSearch>(
            this.#fetch,
            `${this.#base}/api/v0/searches/${encodeURIComponent(search.id)}?includeResponses=true`,
            { headers, signal: pollCtrl.signal },
          );
        } catch (err) {
          if (pollCtrl.signal.aborted) break; // configured search window expired normally; preserve partial results
          throw err;
        } finally {
          clearTimeout(pollTimer);
        }
        polls++;
        responses = cur.responses ?? responses;
        if (cur.isComplete || (responses.length >= 15 && Date.now() - started > 1200)) break;
      }
      this.lastLatencyMs = Date.now() - started;
    } finally {
      void send(this.#fetch, `${this.#base}/api/v0/searches/${encodeURIComponent(search.id)}`, { method: 'DELETE', headers }).catch(() => undefined);
    }

    const releases: IndexerRelease[] = [];
    const isAlbumSearch = Boolean(q.album);
    const normArtist = q.artist ? normText(q.artist) : '';
    const normTerm = normText(term);
    const requestedTrack = normArtist && normTerm.startsWith(`${normArtist} `)
      ? normTerm.slice(normArtist.length).trim()
      : normArtist && normTerm.endsWith(` ${normArtist}`)
        ? normTerm.slice(0, -normArtist.length).trim()
        : normTerm;
    const requestedTokens = requestedTrack.split(' ').filter(Boolean);

    for (const peer of responses) {
      const audio = (peer.files ?? []).filter((f) => AUDIO_EXT.test(f.filename) && f.size > 0);
      if (!audio.length) continue;
      if (isAlbumSearch) {
        const byDir = new Map<string, RawSlskdFile[]>();
        for (const f of audio) {
          const d = dirName(f.filename);
          const list = byDir.get(d) ?? [];
          list.push(f);
          byDir.set(d, list);
        }
        for (const [dir, files] of byDir) {
          const folderLabel = peerAlbumLabel(dir, files[0]!.filename, q.artist);
          const fmt = formatTag(files);
          const totalBytes = files.reduce((s, f) => s + f.size, 0);
          releases.push({
            guid: `slskd:${peer.username}:${dir || normPath(files[0]!.filename)}`,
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
        const candidates = audio.map((f) => {
          const fileStem = baseName(f.filename).replace(AUDIO_EXT, '');
          const label = peerTrackLabel(f.filename, q.artist);
          const stemNorm = normText(fileStem);
          const labelNorm = normText(label);
          const artistOk = !normArtist || labelNorm.includes(normArtist);
          const exactStem = Boolean(requestedTrack) && stemNorm === requestedTrack;
          const stemMatch = Boolean(requestedTrack) && stemNorm.includes(requestedTrack);
          const labelMatch = Boolean(requestedTrack) && (
            labelNorm.includes(requestedTrack)
            || (!normArtist && requestedTokens.length > 0 && requestedTokens.every((t) => labelNorm.includes(t)))
          );
          const rank = artistOk ? (exactStem ? 3 : stemMatch ? 2 : labelMatch ? 1 : 0) : 0;
          return { f, label, rank };
        });
        const matched = candidates.filter((c) => c.rank > 0).sort((a, b) => b.rank - a.rank);
        const unmatched = candidates.filter((c) => c.rank === 0);
        const selected = [...matched, ...unmatched.slice(0, Math.max(0, 3 - matched.length))];
        for (const { f, label } of selected) {
          const fmt = formatTag([f]);
          releases.push({
            guid: `slskd:${peer.username}:${normPath(f.filename)}`,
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

type RawSlskdApplication = {
  version?: { full?: string; current?: string };
  server?: {
    address?: string;
    state?: string;
    isConnected?: boolean;
    isLoggedIn?: boolean;
    isTransitioning?: boolean;
  };
};

type RawSlskdOptions = {
  directories?: {
    downloads?: string;
    incomplete?: string;
  };
  transfers?: {
    download?: {
      destination?: {
        subdirectory?: string;
      };
    };
  };
  remoteFileManagement?: boolean;
};

function sanitizeSlskdSegment(seg: string): string {
  return seg.replace(/[<>:"/\\|?*]/g, '_').trim();
}

function deriveSlskdLocalPaths(
  downloadsRoot: string | undefined,
  subdirTemplate: string | undefined,
  username: string,
  normDir: string,
  fileName?: string,
): string | undefined {
  if (!downloadsRoot) return undefined;
  const tpl = subdirTemplate === undefined ? '${SOURCE_DIRECTORY}' : subdirTemplate.trim();
  const leafDir = sanitizeSlskdSegment(baseName(normDir));
  const cleanFile = fileName ? sanitizeSlskdSegment(baseName(fileName)) : '';
  let sub = '';
  if (tpl === '' || tpl === '{}') {
    sub = '';
  } else if (tpl === '${SOURCE_DIRECTORY}') {
    sub = leafDir;
  } else if (tpl === '${SOURCE_USERNAME}') {
    sub = sanitizeSlskdSegment(username);
  } else if (tpl === '${SOURCE_USERNAME}/${SOURCE_DIRECTORY}') {
    sub = [sanitizeSlskdSegment(username), leafDir].filter(Boolean).join('/');
  } else {
    // Unknown custom template: fall back to leafDir only if template references SOURCE_DIRECTORY.
    sub = tpl.includes('${SOURCE_DIRECTORY}') ? leafDir : '';
  }
  const parts = [sub, cleanFile].filter(Boolean);
  return parts.length ? joinRemotePath(downloadsRoot, ...parts) : downloadsRoot;
}

function mapSlskdState(raw = ''): QueueState {
  const s = raw.toLowerCase();
  if (s.includes('errored') || s.includes('rejected') || s.includes('cancelled') || s.includes('aborted') || s.includes('timedout')) return 'failed';
  // Note: slskd flags enum includes "Completed" in failed states too ("Completed, Errored"). Only "Succeeded" (or bare "Completed") is complete.
  if (s.includes('succeeded') || s.trim() === 'completed') return 'completed';
  if (s.includes('inprogress') || s.includes('initializing')) return 'downloading';
  if (s.includes('queued') || s.includes('requested')) return 'queued';
  return 'queued';
}

export class SlskdClient implements DownloadClient {
  readonly protocol = 'soulseek' as const;
  readonly #base: string;
  readonly #apiKey?: string;
  readonly #fetch: FetchFn;
  #cachedOptions?: { downloadsDir?: string; subdirTemplate?: string } | null;

  constructor(s: ClientSettings) {
    this.#base = s.url.replace(/\/+$/, '');
    this.#apiKey = s.apiKey;
    this.#fetch = s.fetch ?? fetch;
  }

  async #loadOptions(): Promise<{ downloadsDir?: string; subdirTemplate?: string } | null> {
    if (this.#cachedOptions !== undefined) return this.#cachedOptions;
    try {
      const opts = await slskdJson<RawSlskdOptions>(this.#fetch, `${this.#base}/api/v0/options`, { headers: slskdHeaders(this.#apiKey) });
      this.#cachedOptions = {
        downloadsDir: opts.directories?.downloads?.trim() || undefined,
        subdirTemplate: opts.transfers?.download?.destination?.subdirectory,
      };
      return this.#cachedOptions;
    } catch {
      // Do not permanently cache transient network/startup failures so subsequent polls recover automatically.
      return null;
    }
  }

  async test(): Promise<TestResult> {
    return runTest(async () => {
      const data = await slskdJson<RawSlskdApplication>(
        this.#fetch,
        `${this.#base}/api/v0/application`,
        { headers: slskdHeaders(this.#apiKey) },
      );
      return data.version?.full ?? data.version?.current ?? 'slskd';
    });
  }

  async inspect(): Promise<ClientInfo> {
    const [app, opts] = await Promise.all([
      slskdJson<RawSlskdApplication>(this.#fetch, `${this.#base}/api/v0/application`, { headers: slskdHeaders(this.#apiKey) }),
      slskdJson<RawSlskdOptions>(this.#fetch, `${this.#base}/api/v0/options`, { headers: slskdHeaders(this.#apiKey) }).catch(() => null),
    ]);
    const version = app.version?.full ?? app.version?.current ?? 'slskd';
    const downloadsDir = opts?.directories?.downloads?.trim() || undefined;
    const subdirTemplate = opts?.transfers?.download?.destination?.subdirectory;
    this.#cachedOptions = opts ? { downloadsDir, subdirTemplate } : null;

    const diagnostics: ClientDiagnostic[] = [];
    if (app.server && (!app.server.isConnected || !app.server.isLoggedIn)) {
      diagnostics.push({
        code: 'slskd-server-disconnected',
        severity: 'error',
        title: 'slskd is not connected to the Soulseek network',
        detail: `slskd is running, but its Soulseek server state is “${app.server.state || 'Disconnected'}”. Searches and downloads won’t work until it logs in.`,
        suggestion: 'Check your Soulseek username/password and connection settings in slskd.',
      });
    }
    if (
      subdirTemplate !== undefined
      && subdirTemplate.trim() !== '${SOURCE_DIRECTORY}'
      && subdirTemplate.trim() !== '{}'
      && subdirTemplate.trim() !== ''
      && subdirTemplate.trim() !== '${SOURCE_USERNAME}'
      && subdirTemplate.trim() !== '${SOURCE_USERNAME}/${SOURCE_DIRECTORY}'
    ) {
      diagnostics.push({
        code: 'slskd-custom-subdir',
        severity: 'warning',
        title: 'slskd uses a custom download subdirectory template',
        detail: `slskd’s destination subdirectory template is “${subdirTemplate}” instead of the default “\${SOURCE_DIRECTORY}”. Muse may need manual import if completed folders land in unexpected paths.`,
      });
    }
    return {
      version,
      downloadDirs: downloadsDir ? [downloadsDir] : [],
      ...(downloadsDir ? { defaultDownloadDir: downloadsDir } : {}),
      diagnostics,
    };
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    if (req.paused) throw new Error('slskd does not support adding downloads paused');
    const parsed = req.url ? decodeSlskdUrl(req.url) : null;
    if (!parsed) throw new Error('Expected a Soulseek (slskd://) release link');
    const res = await send(this.#fetch, `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(parsed.username)}`, {
      method: 'POST',
      headers: slskdHeaders(this.#apiKey),
      body: JSON.stringify(parsed.files),
    });
    expectOk(res, 'slskd');
    const first = normPath(parsed.files[0]!.filename);
    const key = parsed.files.length === 1 ? first : dirName(first) || first;
    return { id: `${parsed.username}::${key}` };
  }

  async list(): Promise<QueueItem[]> {
    const [users, opts] = await Promise.all([
      slskdJson<RawTransferUser[]>(this.#fetch, `${this.#base}/api/v0/transfers/downloads`, { headers: slskdHeaders(this.#apiKey) }),
      this.#loadOptions(),
    ]);
    const downloadsDir = opts?.downloadsDir;
    const subdirTpl = opts?.subdirTemplate;
    const items: QueueItem[] = [];
    for (const u of Array.isArray(users) ? users : []) {
      for (const dir of u.directories ?? []) {
        const files = dir.files ?? [];
        if (!files.length) continue;
        const normDir = normPath(dir.directory);
        if (files.length > 1 && normDir) {
          const sizeBytes = files.reduce((s, f) => s + (f.size || 0), 0);
          const downloadedBytes = files.reduce((s, f) => s + (f.bytesTransferred || 0), 0);
          // Judge album completion on audio tracks when present so a failed cover.jpg/.nfo/.log never poisons an album.
          const audioFiles = files.filter((f) => /\.(flac|mp3|m4a|aac|ogg|opus|wav|aiff|alac|wma|ape|wv|dsf|dff)$/i.test(f.filename));
          const judged = audioFiles.length > 0 ? audioFiles : files;
          const states = judged.map((f) => mapSlskdState(f.state));
          const state: QueueState = states.some((x) => x === 'downloading') ? 'downloading'
            : states.some((x) => x === 'queued') ? 'queued'
            : states.every((x) => x === 'completed') ? 'completed'
            : 'failed';
          const name = baseName(normDir) || normDir;
          const contentPath = deriveSlskdLocalPaths(downloadsDir, subdirTpl, u.username, normDir);
          items.push({
            id: `${u.username}::${normDir}`,
            name,
            sizeBytes,
            downloadedBytes,
            progress: sizeBytes > 0 ? clamp01(downloadedBytes / sizeBytes) : state === 'completed' ? 1 : 0,
            state,
            savePath: downloadsDir ?? (dirName(normDir) || '.'),
            ...(contentPath ? { contentPath } : {}),
            errorMessage: state === 'failed' ? (judged.find((f) => f.exception)?.exception ?? files.find((f) => f.exception)?.exception ?? undefined) : undefined,
          });
        }
        for (const f of files) {
          const filePath = normPath(f.filename);
          const fileDir = dirName(filePath) || normDir;
          const sizeBytes = f.size || 0;
          const downloadedBytes = f.bytesTransferred || 0;
          const state = mapSlskdState(f.state);
          const contentPath = deriveSlskdLocalPaths(downloadsDir, subdirTpl, u.username, fileDir, filePath);
          items.push({
            id: `${u.username}::${filePath}`,
            name: baseName(filePath) || filePath,
            sizeBytes,
            downloadedBytes,
            progress: sizeBytes > 0 ? clamp01(downloadedBytes / sizeBytes) : state === 'completed' ? 1 : 0,
            state,
            savePath: downloadsDir ?? (fileDir || '.'),
            ...(contentPath ? { contentPath } : {}),
            errorMessage: f.exception ?? undefined,
          });
        }
      }
    }
    return items;
  }

  async remove(id: string): Promise<void> {
    const sep = id.indexOf('::');
    if (sep < 0) return;
    const username = id.slice(0, sep);
    const target = normPath(id.slice(sep + 2));
    const lookupRes = await send(
      this.#fetch,
      `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(username)}`,
      { headers: slskdHeaders(this.#apiKey) },
    );
    if (lookupRes.status === 404) return;
    expectOk(lookupRes, 'slskd');
    const lookupText = await lookupRes.text();
    const user = (lookupText ? JSON.parse(lookupText) : null) as RawTransferUser | null;
    if (!user) return;
    const targetLower = target.toLowerCase();
    for (const dir of user.directories ?? []) {
      const normDirLower = normPath(dir.directory).toLowerCase();
      for (const f of dir.files ?? []) {
        if (f.id && (normPath(f.filename).toLowerCase() === targetLower || normDirLower === targetLower)) {
          const delRes = await send(
            this.#fetch,
            `${this.#base}/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(f.id)}?remove=true`,
            { method: 'DELETE', headers: slskdHeaders(this.#apiKey) },
          );
          if (delRes.status === 404) continue;
          expectOk(delRes, 'slskd');
        }
      }
    }
  }
}
