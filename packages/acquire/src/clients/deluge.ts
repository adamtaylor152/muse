import { joinUrl, send, toBase64, type FetchFn } from '../http.ts';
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

interface DeTorrent {
  name: string;
  total_size: number;
  total_wanted?: number;
  total_done: number;
  progress: number;
  eta: number;
  state: string;
  save_path?: string;
  download_location?: string;
  label?: string;
  ratio?: number;
  seeding_time?: number;
  message?: string;
  num_seeds?: number;
  num_peers?: number;
  download_payload_rate?: number;
  upload_payload_rate?: number;
  tracker_status?: string;
  trackers?: { url: string }[];
}

interface DeConfig {
  download_location?: string;
  move_completed?: boolean;
  move_completed_path?: string;
  stop_seed_at_ratio?: boolean;
  stop_seed_ratio?: number;
  remove_seed_at_ratio?: boolean;
  max_download_speed?: number;
}

const FIELDS = ['name', 'total_size', 'total_wanted', 'total_done', 'progress', 'eta', 'state', 'save_path', 'download_location', 'label', 'ratio', 'seeding_time', 'message', 'num_seeds', 'num_peers', 'download_payload_rate', 'upload_payload_rate'];
const VALID_DELUGE_LABEL = /^[a-z0-9_-]+$/;
const LOW_SPACE_BYTES = 1024 * 1024 * 1024;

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

/** Deluge Web UI JSON-RPC client (password login, session cookie, auto-connect to an online daemon). */
export class DelugeClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private cookie?: string;
  private loginPromise?: Promise<void>;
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
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      this.cookie = undefined;
      const ok = await this.raw<boolean>('auth.login', [this.settings.password ?? '']);
      if (!ok) throw new Error('Wrong username or password');
      if (await this.raw<boolean>('web.connected', [])) return;
      const hosts = await this.raw<[string, ...unknown[]][]>('web.get_hosts', []);
      if (!hosts.length) throw new Error('Deluge web UI has no daemon configured');
      // Prefer an Online host if multiple are configured; fall back to the first host for minimal mocks.
      let targetHost = hosts[0]!;
      if (hosts.length > 1) {
        for (const h of hosts) {
          const st = await this.raw<[string, string, ...unknown[]] | null>('web.get_host_status', [h[0]]).catch(() => null);
          if (st && /online|connected/i.test(String(st[1] ?? ''))) {
            targetHost = h;
            break;
          }
        }
      }
      await this.raw('web.connect', [targetHost[0]]);
    })();
    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = undefined;
    }
  }

  private async call<T>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.cookie || this.loginPromise) await this.login();
    try {
      return await this.raw<T>(method, params);
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      // 1 = not authenticated. Anything else may mean the daemon restarted and the web UI lost it ("Unknown method").
      if (e.code !== 1 && (await this.raw<boolean>('web.connected', []).catch(() => true))) throw e;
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

  async inspect(category?: string | string[]): Promise<ClientInfo> {
    await this.login();
    const version = await this.raw<string>('daemon.info', []);
    const [cfg, plugins, freeSpace] = await Promise.all([
      this.call<DeConfig>('core.get_config_values', [[
        'download_location',
        'move_completed',
        'move_completed_path',
        'stop_seed_at_ratio',
        'stop_seed_ratio',
        'remove_seed_at_ratio',
        'max_download_speed',
      ]]).catch(() => null),
      this.call<string[]>('core.get_enabled_plugins', []).catch(() => null),
      this.call<number>('core.get_free_space', []).catch(() => null),
    ]);

    const diagnostics: ClientDiagnostic[] = [];
    const defaultDownloadDir = cfg?.download_location?.trim() || undefined;
    const moveCompletedDir = cfg?.move_completed && cfg.move_completed_path?.trim() ? cfg.move_completed_path.trim() : undefined;
    const hasLabelPlugin = Boolean(plugins && plugins.some((p) => p.toLowerCase() === 'label'));
    const existingLabels = hasLabelPlugin
      ? await this.call<string[]>('label.get_labels', []).catch(() => null)
      : null;

    if (cfg?.remove_seed_at_ratio) {
      diagnostics.push({
        code: 'deluge-auto-remove',
        severity: 'error',
        title: 'Deluge is set to auto-remove torrents at share ratio',
        detail: 'Deluge has “Remove at ratio” (remove_seed_at_ratio) enabled. Completed torrents can be deleted before Muse imports them.',
        suggestion: 'In Deluge → Preferences → Queue, uncheck “Remove at ratio” and let Muse remove completed downloads after import.',
      });
    }

    const requestedCats = normalizeCategoryList(category);
    if (requestedCats.length > 0) {
      for (const cat of requestedCats) {
        const normalized = cat.toLowerCase();
        if (!VALID_DELUGE_LABEL.test(normalized)) {
          diagnostics.push({
            code: 'deluge-invalid-label',
            severity: 'warning',
            title: `Category “${cat}” contains characters Deluge rejects`,
            detail: 'Deluge’s Label plugin only allows lowercase letters, numbers, hyphens, and underscores (no spaces or special characters).',
            suggestion: 'Change the category to a simple name like “movies”, “tv”, or “muse”.',
          });
        }
      }
      if (plugins && !hasLabelPlugin) {
        diagnostics.push({
          code: 'deluge-label-plugin-disabled',
          severity: 'error',
          title: 'Deluge Label plugin is disabled',
          detail: `Muse is configured to tag downloads with ${requestedCats.length === 1 ? `category “${requestedCats[0]}”` : `categories (${requestedCats.join(', ')})`}, but Deluge’s built-in Label plugin is not enabled. Adding or filtering downloads by category will fail.`,
          suggestion: 'Enable the “Label” plugin in Deluge → Preferences → Plugins (or clear the categories in Muse).',
        });
      }
    }

    const freeSpaceBytes = typeof freeSpace === 'number' && freeSpace >= 0 ? freeSpace : undefined;
    if (freeSpaceBytes !== undefined && freeSpaceBytes < LOW_SPACE_BYTES) {
      diagnostics.push({
        code: 'deluge-low-space',
        severity: 'warning',
        title: 'Deluge download drive is nearly full',
        detail: `Only ${Math.round(freeSpaceBytes / (1024 * 1024))} MB free on Deluge’s download disk.`,
        suggestion: 'Free up space or clean up old seeds.',
      });
    }

    const incompleteDownloadDir = moveCompletedDir && defaultDownloadDir && moveCompletedDir !== defaultDownloadDir
      ? defaultDownloadDir
      : undefined;
    const downloadDirs = [...new Set([moveCompletedDir, defaultDownloadDir].filter((d): d is string => Boolean(d)))];
    return {
      version,
      downloadDirs,
      ...(defaultDownloadDir ? { defaultDownloadDir } : {}),
      ...(moveCompletedDir ? { categoryDownloadDir: moveCompletedDir } : {}),
      ...(incompleteDownloadDir ? { incompleteDownloadDir } : {}),
      ...(freeSpaceBytes !== undefined ? { freeSpaceBytes } : {}),
      ...(existingLabels && existingLabels.length ? { categories: existingLabels } : {}),
      diagnostics,
    };
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const options: Record<string, unknown> = { add_paused: Boolean(req.paused) };
    if (req.savePath) {
      options.download_location = req.savePath;
      options.move_completed = false;
    }
    if (req.seedRatioLimit !== undefined && req.seedRatioLimit > 0) {
      options.stop_at_ratio = true;
      options.stop_ratio = req.seedRatioLimit;
      options.remove_at_ratio = false;
    }
    const id = src.kind === 'magnet'
      ? await this.call<string | null>('core.add_torrent_magnet', [src.uri, options])
      : await this.call<string | null>('core.add_torrent_file', [`${src.hash}.torrent`, toBase64(src.data), options]);
    const hash = (id ?? src.hash).toLowerCase();
    if (req.category) {
      const label = req.category.toLowerCase();
      // Requires Deluge's Label plugin; "label already exists" errors are expected.
      await this.call('label.add', [label]).catch(() => undefined);
      try {
        await this.call('label.set_torrent', [hash, label]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/unknown method|label/i.test(msg)) {
          throw new Error(`Torrent added to Deluge, but setting label “${label}” failed — enable Deluge’s Label plugin (${msg})`);
        }
        throw err;
      }
    }
    return { id: hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const filter = category ? { label: category.toLowerCase() } : {};
    let ui = await this.call<{ connected?: boolean; torrents?: Record<string, DeTorrent> | null }>('web.update_ui', [FIELDS, filter]);
    if (ui.connected === false) {
      // The web UI lost its daemon (e.g. after a restart); reconnect instead of reporting an empty queue.
      await this.login();
      ui = await this.raw('web.update_ui', [FIELDS, filter]);
      if (ui.connected === false) throw new Error('Deluge web UI is not connected to a daemon');
    }
    return Object.entries(ui.torrents ?? {}).map(([hash, t]) => {
      const dir = t.download_location || t.save_path;
      const item: QueueItem = {
        id: hash.toLowerCase(),
        name: t.name,
        // total_wanted excludes files the user set to skip; total_size counts every file in the torrent.
        sizeBytes: t.total_wanted ?? t.total_size,
        downloadedBytes: t.total_done,
        progress: clamp01(t.progress / 100),
        state: state(t),
      };
      if (t.eta > 0) item.etaSeconds = t.eta;
      if (dir) item.savePath = dir;
      if (t.label) item.category = t.label;
      if (t.ratio !== undefined && t.ratio >= 0) item.ratio = t.ratio;
      if (t.seeding_time !== undefined && Number.isFinite(t.seeding_time) && t.seeding_time >= 0) item.seedingSeconds = t.seeding_time;
      if (t.download_payload_rate !== undefined && t.download_payload_rate > 0) item.downloadSpeedBps = Math.round(t.download_payload_rate);
      if (t.upload_payload_rate !== undefined && t.upload_payload_rate > 0) item.uploadSpeedBps = Math.round(t.upload_payload_rate);
      if (t.num_seeds !== undefined && t.num_seeds >= 0) item.seeders = t.num_seeds;
      if (t.num_peers !== undefined && t.num_peers >= 0) item.leechers = t.num_peers;
      if (t.state === 'Error' && t.message) item.errorMessage = t.message;
      return item;
    });
  }

  async trackers(id: string): Promise<{ url: string; working: boolean; message?: string }[]> {
    const st = await this.call<Pick<DeTorrent, 'trackers' | 'tracker_status'> | null>('core.get_torrent_status', [id, ['trackers', 'tracker_status']]);
    const list = st?.trackers ?? [];
    const statusText = st?.tracker_status?.trim() || '';
    const isError = Boolean(statusText && /error|unregistered|not registered|deleted|dead|truncated|failure|timed out|not found|banned|invalid/i.test(statusText));
    return list
      .filter((t) => /^https?:|^udp:/i.test(t.url))
      .map((t) => ({
        url: t.url,
        working: !isError,
        message: isError ? statusText : undefined,
      }));
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    await this.call('core.remove_torrent', [id, deleteData]);
  }

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    // max_download_speed is KiB/s; -1 (or any value <= 0) means unlimited.
    const before = limited ? await this.call<number>('core.get_config_value', ['max_download_speed']).catch(() => undefined) : undefined;
    await this.call('core.set_config', [{ max_download_speed: limited ? (limitKbps > 0 ? limitKbps : 2000) : restoreKbps > 0 ? restoreKbps : -1 }]);
    return typeof before === 'number' ? Math.max(0, Math.round(before)) : undefined;
  }
}
