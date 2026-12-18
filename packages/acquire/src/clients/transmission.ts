import { basicAuth, joinUrl, send, toBase64, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import {
  clamp01,
  normalizeCategoryList,
  runTest,
  type AddRequest,
  type ClientDiagnostic,
  type ClientInfo,
  type ClientSettings,
  type DownloadClient,
  type QueueItem,
  type QueueState,
  type TestResult,
} from '../types.ts';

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
  rateUpload?: number;
  trackerStats?: {
    announce: string;
    hasAnnounced?: boolean;
    lastAnnounceSucceeded?: boolean;
    lastAnnounceResult?: string;
    lastAnnounceTimedOut?: boolean;
  }[];
}

interface TrSession {
  version?: string;
  'rpc-version'?: number;
  'rpc-version-semver'?: string;
  'download-dir'?: string;
  'download-dir-free-space'?: number;
  'incomplete-dir-enabled'?: boolean;
  'incomplete-dir'?: string;
  seedRatioLimited?: boolean;
  seedRatioLimit?: number;
  'idle-seeding-limit-enabled'?: boolean;
  'idle-seeding-limit'?: number;
  'rename-partial-files'?: boolean;
}

const FIELDS = ['hashString', 'name', 'sizeWhenDone', 'leftUntilDone', 'percentDone', 'eta', 'status', 'downloadDir', 'labels', 'uploadRatio', 'secondsSeeding', 'error', 'errorString', 'peersSendingToUs', 'rateDownload', 'rateUpload'];
const LOW_SPACE_BYTES = 1024 * 1024 * 1024;

function state(t: TrTorrent): QueueState {
  if (t.error === 3) return 'failed'; // 1-2 are tracker warnings/errors, 3 is a local error
  switch (t.status) {
    case 0: return t.percentDone >= 1 && t.leftUntilDone === 0 ? 'completed' : 'paused';
    case 1:
    case 2: return 'queued'; // verifying local data — never import while checking
    case 4: return !t.peersSendingToUs && !t.rateDownload ? 'stalled' : 'downloading';
    case 5:
    case 6: return 'seeding';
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
  private rpcVersion?: number;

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
    return runTest(async () => {
      const session = await this.rpc<{ version?: string; 'rpc-version'?: number }>('session-get', { fields: ['version', 'rpc-version'] });
      if (typeof session['rpc-version'] === 'number') this.rpcVersion = session['rpc-version'];
      return session.version;
    });
  }

  async inspect(category?: string | string[]): Promise<ClientInfo> {
    const session = await this.rpc<TrSession>('session-get', {
      fields: [
        'version',
        'rpc-version',
        'rpc-version-semver',
        'download-dir',
        'download-dir-free-space',
        'incomplete-dir-enabled',
        'incomplete-dir',
        'seedRatioLimited',
        'seedRatioLimit',
        'idle-seeding-limit-enabled',
        'idle-seeding-limit',
        'rename-partial-files',
      ],
    });
    if (typeof session['rpc-version'] === 'number') this.rpcVersion = session['rpc-version'];

    const defaultDownloadDir = session['download-dir']?.trim() || undefined;
    let freeSpaceBytes = typeof session['download-dir-free-space'] === 'number' && session['download-dir-free-space'] >= 0
      ? session['download-dir-free-space']
      : undefined;
    if (defaultDownloadDir && (this.rpcVersion === undefined || this.rpcVersion >= 15)) {
      const fs = await this.rpc<{ 'size-bytes'?: number }>('free-space', { path: defaultDownloadDir }).catch(() => null);
      if (typeof fs?.['size-bytes'] === 'number' && fs['size-bytes'] >= 0) freeSpaceBytes = fs['size-bytes'];
    }

    const diagnostics: ClientDiagnostic[] = [];
    const requestedCats = normalizeCategoryList(category);
    if (requestedCats.length > 0 && this.rpcVersion !== undefined && this.rpcVersion < 16) {
      diagnostics.push({
        code: 'transmission-no-labels',
        severity: 'warning',
        title: `Transmission RPC v${this.rpcVersion} doesn’t support labels`,
        detail: `Transmission added torrent labels in 3.0 (RPC v16). Category filtering (${requestedCats.map((c) => `“${c}”`).join(', ')}) won’t work on older Transmission versions.`,
        suggestion: 'Upgrade Transmission to 3.0+ or leave categories blank so Muse can track downloads cleanly.',
      });
    }
    if (session['incomplete-dir-enabled'] && session['incomplete-dir']?.trim()) {
      diagnostics.push({
        code: 'transmission-incomplete-dir',
        severity: 'info',
        title: 'Separate incomplete downloads directory enabled',
        detail: `Transmission writes in-progress downloads to ${session['incomplete-dir'].trim()} and moves finished torrents to ${defaultDownloadDir ?? 'the download directory'}. Keep both on the same filesystem for instant moves.`,
      });
    }
    if (freeSpaceBytes !== undefined && freeSpaceBytes < LOW_SPACE_BYTES) {
      diagnostics.push({
        code: 'transmission-low-space',
        severity: 'warning',
        title: 'Transmission download drive is nearly full',
        detail: `Only ${Math.round(freeSpaceBytes / (1024 * 1024))} MB free in ${defaultDownloadDir ?? 'Transmission’s download folder'}.`,
        suggestion: 'Free up space or clean up old seeds.',
      });
    }

    const incompleteDownloadDir = session['incomplete-dir-enabled'] && session['incomplete-dir']?.trim()
      ? session['incomplete-dir'].trim()
      : undefined;
    return {
      ...(session.version ? { version: session.version } : {}),
      ...(session['rpc-version-semver'] ? { apiVersion: session['rpc-version-semver'] } : session['rpc-version'] ? { apiVersion: String(session['rpc-version']) } : {}),
      downloadDirs: defaultDownloadDir ? [defaultDownloadDir] : [],
      ...(defaultDownloadDir ? { defaultDownloadDir } : {}),
      ...(incompleteDownloadDir ? { incompleteDownloadDir } : {}),
      ...(freeSpaceBytes !== undefined ? { freeSpaceBytes } : {}),
      diagnostics,
    };
  }

  private rpcVersionProbed = false;

  private async ensureRpcVersion(): Promise<number | undefined> {
    if (this.rpcVersion !== undefined || this.rpcVersionProbed) return this.rpcVersion;
    this.rpcVersionProbed = true;
    try {
      const session = await this.rpc<{ 'rpc-version'?: number }>('session-get', { fields: ['rpc-version'] });
      if (typeof session['rpc-version'] === 'number') this.rpcVersion = session['rpc-version'];
    } catch {
      // Older or mocked endpoints may omit session-get fields; fall back to conservative defaults.
    }
    return this.rpcVersion;
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const ver = req.category ? await this.ensureRpcVersion() : this.rpcVersion;
    const args: Record<string, unknown> = src.kind === 'magnet' ? { filename: src.uri } : { metainfo: toBase64(src.data) };
    if (req.savePath) args['download-dir'] = req.savePath;
    if (req.paused) args.paused = true;
    // Transmission 4.0+ (RPC v17+) supports `labels` in torrent-add; 3.x (RPC v16) requires a follow-up torrent-set.
    if (req.category && (ver === undefined || ver >= 17)) args.labels = [req.category];
    if (req.priority !== undefined) args.bandwidthPriority = req.priority;
    const out = await this.rpc<Record<string, { hashString?: string; id?: number } | undefined>>('torrent-add', args);
    const added = out['torrent-added'] ?? out['torrent-duplicate'];
    const hash = (added?.hashString ?? src.hash).toLowerCase();
    const setArgs: Record<string, unknown> = {};
    if (req.category && ver === 16) {
      setArgs.labels = [req.category];
    }
    if (req.seedRatioLimit !== undefined && req.seedRatioLimit > 0) {
      setArgs.seedRatioMode = 1;
      setArgs.seedRatioLimit = req.seedRatioLimit;
    }
    // No seed-time limit here: Transmission's seedIdleLimit counts idle minutes, not total seed time.
    // apps/server/src/seeding.ts enforces seedTimeMinutes from secondsSeeding, as it does for Deluge and rTorrent.
    if (Object.keys(setArgs).length) {
      await this.rpc('torrent-set', { ids: [hash], ...setArgs }).catch(() => undefined);
    }
    return { id: hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const ver = category ? await this.ensureRpcVersion() : this.rpcVersion;
    const fields = ver !== undefined && ver < 16
      ? FIELDS.filter((f) => f !== 'labels')
      : FIELDS;
    const { torrents } = await this.rpc<{ torrents: TrTorrent[] }>('torrent-get', { fields });
    const canFilterLabels = ver === undefined || ver >= 16;
    const catLower = category?.toLowerCase();
    return torrents
      .filter((t) => !catLower || !canFilterLabels || Boolean(t.labels?.some((l) => l.toLowerCase() === catLower)))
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
        if (typeof t.rateDownload === 'number' && t.rateDownload >= 0) item.downloadSpeedBps = t.rateDownload;
        if (typeof t.rateUpload === 'number' && t.rateUpload >= 0) item.uploadSpeedBps = t.rateUpload;
        if (t.error === 1 || t.error === 2) item.trackerError = t.errorString || 'Tracker warning/error';
        if (t.error && t.errorString) item.errorMessage = t.errorString;
        return item;
      });
  }

  async trackers(id: string): Promise<{ url: string; working: boolean; message?: string }[]> {
    const { torrents } = await this.rpc<{ torrents: TrTorrent[] }>('torrent-get', {
      ids: [id],
      fields: ['trackerStats'],
    });
    const stats = torrents[0]?.trackerStats ?? [];
    return stats
      .filter((s) => /^https?:|^udp:/i.test(s.announce))
      .map((s) => ({
        url: s.announce,
        working: !s.hasAnnounced || Boolean(s.lastAnnounceSucceeded),
        message: s.lastAnnounceResult && s.lastAnnounceResult !== 'Success' ? s.lastAnnounceResult : undefined,
      }));
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    await this.rpc('torrent-remove', { ids: [id], 'delete-local-data': deleteData });
  }

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    if (limitKbps <= 0) {
      // Turtle mode only: the user's regular speed limit is left alone.
      await this.rpc('session-set', { 'alt-speed-enabled': limited });
      return undefined;
    }
    if (!limited) {
      await this.rpc('session-set', restoreKbps > 0
        ? { 'speed-limit-down': restoreKbps, 'speed-limit-down-enabled': true }
        : { 'speed-limit-down-enabled': false });
      return undefined;
    }
    const before = await this.rpc<{ 'speed-limit-down'?: number; 'speed-limit-down-enabled'?: boolean }>('session-get', {
      fields: ['speed-limit-down', 'speed-limit-down-enabled'],
    }).catch(() => null);
    await this.rpc('session-set', { 'speed-limit-down': limitKbps, 'speed-limit-down-enabled': true });
    if (!before) return undefined;
    return before['speed-limit-down-enabled'] && (before['speed-limit-down'] ?? 0) > 0 ? before['speed-limit-down'] : 0;
  }
}
