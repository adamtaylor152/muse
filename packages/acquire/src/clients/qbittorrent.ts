import { isRemoteAbsolute, joinRemotePath, joinUrl, send, type FetchFn } from '../http.ts';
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

interface QbTorrent {
  hash: string;
  name: string;
  size: number;
  completed?: number;
  progress: number;
  eta: number;
  state: string;
  save_path?: string;
  content_path?: string;
  category?: string;
  ratio?: number;
  seeding_time?: number;
  num_seeds?: number;
  num_leechs?: number;
  dlspeed?: number;
  upspeed?: number;
}

interface QbPreferences {
  save_path?: string;
  temp_path_enabled?: boolean;
  temp_path?: string;
  auto_tmm_enabled?: boolean;
  torrent_content_layout?: string;
  max_ratio_enabled?: boolean;
  max_ratio?: number;
  max_seeding_time_enabled?: boolean;
  max_seeding_time?: number;
  max_inactive_seeding_time_enabled?: boolean;
  max_inactive_seeding_time?: number;
  max_ratio_act?: number;
}

interface QbCategory {
  name: string;
  savePath?: string;
}

interface QbTransferInfo {
  connection_status?: string;
  dl_rate_limit?: number;
  up_rate_limit?: number;
}

const STATES: Record<string, QueueState> = {
  error: 'failed',
  missingFiles: 'failed',
  uploading: 'seeding',
  stalledUP: 'seeding',
  forcedUP: 'seeding',
  pausedUP: 'completed',
  stoppedUP: 'completed',
  queuedUP: 'seeding',
  downloading: 'downloading',
  forcedDL: 'downloading',
  metaDL: 'downloading',
  forcedMetaDL: 'downloading',
  allocating: 'downloading',
  moving: 'downloading',
  pausedDL: 'paused',
  stoppedDL: 'paused',
  stalledDL: 'stalled',
  queuedDL: 'queued',
  checkingDL: 'queued',
  checkingUP: 'queued',
  checkingResumeData: 'queued',
};

const LOW_SPACE_BYTES = 1024 * 1024 * 1024; // 1 GiB

function parseSemverTuple(v?: string): [number, number, number] {
  const parts = (v ?? '').trim().replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function gteVersion(a: string | undefined, b: [number, number, number]): boolean {
  const pa = parseSemverTuple(a);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== b[i]!) return pa[i]! > b[i]!;
  }
  return true;
}

/** Resolves a qBittorrent category savePath or temp_path that may be relative to the default save_path. */
function resolveQbRelativePath(
  defaultDownloadDir: string | undefined,
  rawPath: string | undefined,
): string | undefined {
  const trimmed = rawPath?.trim() ?? '';
  if (!trimmed) return undefined;
  if (isRemoteAbsolute(trimmed)) return trimmed;
  const cleanRel = trimmed.replace(/^(?:\.[\\/])+/, '');
  if (!cleanRel) return defaultDownloadDir;
  return defaultDownloadDir ? joinRemotePath(defaultDownloadDir, cleanRel) : cleanRel;
}

function resolveQbCategoryDir(
  defaultDownloadDir: string | undefined,
  rawSavePath: string | undefined,
  catName: string,
  autoTmm?: boolean,
): string | undefined {
  const resolved = resolveQbRelativePath(defaultDownloadDir, rawSavePath);
  if (resolved) return resolved;
  return defaultDownloadDir && autoTmm ? joinRemotePath(defaultDownloadDir, catName) : defaultDownloadDir;
}

/** qBittorrent WebUI API v2 client (v4.x & v5.x, cookie session, re-login on 403). */
export class QBittorrentClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private cookie?: string;
  private loginPromise?: Promise<void>;
  private webApiVersion?: string;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
  }

  private url(path: string): string {
    return joinUrl(this.settings.url, `/api/v2/${path}`);
  }

  private async login(): Promise<void> {
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      const origin = new URL(this.settings.url).origin;
      const body = new URLSearchParams({ username: this.settings.username ?? '', password: this.settings.password ?? '' });
      const res = await send(this.fetchFn, this.url('auth/login'), {
        method: 'POST',
        headers: { referer: origin, origin },
        body,
      });
      const text = (await res.text()).trim();
      if (res.status === 403) {
        if (/ban|too many/i.test(text)) {
          throw new Error('qBittorrent has temporarily banned this IP after too many failed logins');
        }
        if (/host|csrf|unauthorized/i.test(text)) {
          throw new Error('qBittorrent rejected the request due to Host Header or CSRF protection — disable Host Header Validation or check your reverse proxy headers');
        }
        throw new Error('qBittorrent has temporarily banned this IP after too many failed logins');
      }
      // qBittorrent 5.2+ (WebAPI 2.14+) answers bad credentials with 401; older versions with 200 "Fails.".
      if (res.status === 401 || text === 'Fails.') throw new Error('Wrong username or password');
      if (!res.ok) throw new Error(`qBittorrent returned HTTP ${res.status}`);
      const cookies = res.headers.getSetCookie().map((c) => c.split(';')[0]!).filter(Boolean);
      const sid = cookies.find((c) => /^(SID|QBT_SID_\d+)=/.test(c)) ?? cookies[0];
      // No cookie with "Ok." means auth is bypassed for this address (localhost/whitelist).
      this.cookie = sid ?? '';
    })();
    try {
      await this.loginPromise;
    } finally {
      this.loginPromise = undefined;
    }
  }

  private async call(path: string, init: RequestInit = {}, retry = true): Promise<Response> {
    if (this.cookie === undefined) await this.login();
    const origin = new URL(this.settings.url).origin;
    const isMutating = (init.method ?? 'GET').toUpperCase() !== 'GET';
    const headers: Record<string, string> = {
      ...(isMutating ? { referer: origin, origin } : {}),
      ...(init.headers as Record<string, string>),
      ...(this.cookie ? { cookie: this.cookie } : {}),
    };
    const res = await send(this.fetchFn, this.url(path), { ...init, headers });
    if (res.status === 403 && retry) {
      this.cookie = undefined;
      return this.call(path, init, false);
    }
    if (res.status === 403) {
      const text = (await res.text().catch(() => '')).trim();
      if (/host|csrf|referer|origin/i.test(text)) {
        throw new Error('qBittorrent rejected the request due to Host Header or CSRF protection — check your reverse proxy headers');
      }
      throw new Error('Wrong username or password');
    }
    if (!res.ok) throw new Error(`qBittorrent returned HTTP ${res.status}`);
    return res;
  }

  private async getWebApiVersion(): Promise<string | undefined> {
    if (this.webApiVersion !== undefined) return this.webApiVersion || undefined;
    try {
      const v = (await (await this.call('app/webapiVersion')).text()).trim();
      this.webApiVersion = v;
      return v || undefined;
    } catch {
      this.webApiVersion = '';
      return undefined;
    }
  }

  test(): Promise<TestResult> {
    return runTest(async () => (await (await this.call('app/version')).text()).trim());
  }

  async inspect(category?: string | string[]): Promise<ClientInfo> {
    const version = (await (await this.call('app/version')).text()).trim();
    const [apiVersion, prefs, categoriesMap, transferInfo, maindata] = await Promise.all([
      this.getWebApiVersion(),
      this.call('app/preferences').then((r) => r.json() as Promise<QbPreferences>).catch(() => null),
      this.call('torrents/categories').then((r) => r.json() as Promise<Record<string, QbCategory>>).catch(() => null),
      this.call('transfer/info').then((r) => r.json() as Promise<QbTransferInfo>).catch(() => null),
      this.call('sync/maindata?rid=0').then((r) => r.json() as Promise<{ server_state?: { free_space_on_disk?: number } }>).catch(() => null),
    ]);

    const diagnostics: ClientDiagnostic[] = [];
    const defaultDownloadDir = prefs?.save_path?.trim() || undefined;
    const categoryNames = categoriesMap ? Object.keys(categoriesMap) : undefined;
    const requestedCats = normalizeCategoryList(category);
    const categoryDirs: Record<string, string> = {};
    const resolvedCategoryDirs: string[] = [];

    if (categoriesMap) {
      for (const [key, cat] of Object.entries(categoriesMap)) {
        const name = cat?.name?.trim() || key;
        const dir = resolveQbCategoryDir(defaultDownloadDir, cat?.savePath, name, prefs?.auto_tmm_enabled);
        if (dir) categoryDirs[name] = dir;
      }
      for (const catName of requestedCats) {
        const hitEntry = Object.entries(categoriesMap).find(([k, v]) => k.toLowerCase() === catName.toLowerCase() || v?.name?.toLowerCase() === catName.toLowerCase());
        const cat = hitEntry?.[1];
        if (!cat) {
          diagnostics.push({
            code: 'qbt-category-missing',
            severity: 'info',
            title: `Category “${catName}” does not exist yet in qBittorrent`,
            detail: `qBittorrent doesn’t have a “${catName}” category yet. Muse will create it automatically on the next grab, or you can create it in qBittorrent with a dedicated save path.`,
            suggestion: 'Create the category in qBittorrent if you want downloads saved in a custom folder.',
          });
          if (defaultDownloadDir && prefs?.auto_tmm_enabled) {
            const predicted = joinRemotePath(defaultDownloadDir, catName);
            categoryDirs[catName] = predicted;
            resolvedCategoryDirs.push(predicted);
          }
        } else {
          const dir = resolveQbCategoryDir(defaultDownloadDir, cat.savePath, cat.name || catName, prefs?.auto_tmm_enabled);
          if (dir) {
            categoryDirs[cat.name || catName] = dir;
            resolvedCategoryDirs.push(dir);
          }
        }
      }
    }
    const categoryDownloadDir = resolvedCategoryDirs[0];

    const incompleteDownloadDir = prefs?.temp_path_enabled
      ? resolveQbRelativePath(defaultDownloadDir, prefs.temp_path)
      : undefined;

    // Check auto-remove share limits (max_ratio_act: 0 = pause/stop, 1 = remove torrent, 2 = super-seed, 3 = remove + delete files).
    if (prefs) {
      const hasShareLimit = Boolean(
        prefs.max_ratio_enabled
        || prefs.max_seeding_time_enabled
        || prefs.max_inactive_seeding_time_enabled,
      );
      if (hasShareLimit && (prefs.max_ratio_act === 1 || prefs.max_ratio_act === 3)) {
        const deletesFiles = prefs.max_ratio_act === 3;
        diagnostics.push({
          code: 'qbt-auto-remove',
          severity: 'error',
          title: 'qBittorrent is set to auto-remove completed torrents',
          detail: deletesFiles
            ? 'qBittorrent’s share limit action is set to “Remove torrent and its files”. Completed downloads can be deleted before Muse imports them.'
            : 'qBittorrent’s share limit action is set to “Remove torrent”. Completed downloads can vanish from qBittorrent before Muse imports them.',
          suggestion: 'In qBittorrent → Options → BitTorrent → Seeding Limits, change “Then” to “Stop torrent” (or “Pause torrent”) and let Muse remove completed downloads after import.',
        });
      }
      if (incompleteDownloadDir) {
        diagnostics.push({
          code: 'qbt-temp-path',
          severity: 'info',
          title: 'Separate incomplete downloads folder enabled',
          detail: `qBittorrent downloads into ${incompleteDownloadDir} first and moves completed files to ${categoryDownloadDir ?? defaultDownloadDir ?? 'the save path'}. Make sure both folders are on the same drive for instant moves.`,
        });
      }
    }

    if (transferInfo?.connection_status === 'disconnected') {
      diagnostics.push({
        code: 'qbt-disconnected',
        severity: 'warning',
        title: 'qBittorrent reports no network connection',
        detail: 'qBittorrent’s connection status is “disconnected”. Torrents may stall with zero peers.',
        suggestion: 'Check qBittorrent’s network interface binding and VPN status.',
      });
    }

    const freeSpaceBytes = typeof maindata?.server_state?.free_space_on_disk === 'number' && maindata.server_state.free_space_on_disk >= 0
      ? maindata.server_state.free_space_on_disk
      : undefined;
    if (freeSpaceBytes !== undefined && freeSpaceBytes < LOW_SPACE_BYTES) {
      diagnostics.push({
        code: 'qbt-low-space',
        severity: 'warning',
        title: 'qBittorrent download drive is nearly full',
        detail: `Only ${Math.round(freeSpaceBytes / (1024 * 1024))} MB free on qBittorrent’s download disk.`,
        suggestion: 'Free up space or clean up old seeds so new downloads don’t stall.',
      });
    }

    const downloadDirs = [...new Set([...resolvedCategoryDirs, defaultDownloadDir].filter((d): d is string => Boolean(d)))];
    return {
      version,
      ...(apiVersion ? { apiVersion } : {}),
      downloadDirs,
      ...(defaultDownloadDir ? { defaultDownloadDir } : {}),
      ...(categoryDownloadDir ? { categoryDownloadDir } : {}),
      ...(Object.keys(categoryDirs).length ? { categoryDirs } : {}),
      ...(incompleteDownloadDir ? { incompleteDownloadDir } : {}),
      ...(freeSpaceBytes !== undefined ? { freeSpaceBytes } : {}),
      ...(categoryNames ? { categories: categoryNames } : {}),
      diagnostics,
    };
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    if (req.category) {
      // Ensure category exists so qBittorrent honors AutoTMM category paths (409 Conflict if it already exists is expected).
      await this.call('torrents/createCategory', {
        method: 'POST',
        body: new URLSearchParams({ category: req.category, savePath: '' }),
      }).catch(() => undefined);
    }
    const form = new FormData();
    if (src.kind === 'magnet') form.append('urls', src.uri);
    else form.append('torrents', new Blob([new Uint8Array(src.data)], { type: 'application/x-bittorrent' }), `${src.hash}.torrent`);
    if (req.category) form.append('category', req.category);
    if (req.tags?.length) form.append('tags', req.tags.join(','));
    if (req.savePath) {
      form.append('savepath', req.savePath);
      form.append('autoTMM', 'false');
    }
    if (req.paused) {
      form.append('paused', 'true');
      form.append('stopped', 'true');
    }
    if (req.seedRatioLimit !== undefined && req.seedRatioLimit > 0) {
      form.append('ratioLimit', String(req.seedRatioLimit));
    }
    if (req.seedTimeMinutes !== undefined && req.seedTimeMinutes > 0) {
      form.append('seedingTimeLimit', String(Math.round(req.seedTimeMinutes)));
    }
    let text: string;
    try {
      text = (await (await this.call('torrents/add', { method: 'POST', body: form })).text()).trim();
    } catch (err) {
      // qBittorrent 5.2+ (WebAPI 2.14+) answers 409 when every torrent failed to add, duplicates included.
      if (!/HTTP 409$/.test((err as Error).message)) throw err;
      text = 'Fails.';
    }
    if (text === 'Fails.' && !(await this.has(src.hash))) throw new Error('qBittorrent rejected the torrent');
    return { id: src.hash };
  }

  /** Whether qBittorrent already holds this torrent (a rejected add is a duplicate, not a failure). */
  private async has(hash: string): Promise<boolean> {
    const rows = (await (await this.call(`torrents/info?${new URLSearchParams({ hashes: hash.toLowerCase() })}`)).json()) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  }

  async setCategory(id: string, category: string): Promise<void> {
    if (category) {
      await this.call('torrents/createCategory', {
        method: 'POST',
        body: new URLSearchParams({ category, savePath: '' }),
      }).catch(() => undefined);
    }
    await this.call('torrents/setCategory', {
      method: 'POST',
      body: new URLSearchParams({ hashes: id, category }),
    });
  }

  async list(category?: string): Promise<QueueItem[]> {
    const qs = category ? `?${new URLSearchParams({ category })}` : '';
    const torrents = (await (await this.call(`torrents/info${qs}`)).json()) as QbTorrent[];
    return torrents.map((t) => {
      const isMetaDl = t.state === 'metaDL' || t.state === 'forcedMetaDL';
      const metaStalled = isMetaDl && (t.dlspeed ?? 0) === 0 && (t.num_seeds ?? 0) === 0 && (t.num_leechs ?? 0) === 0;
      const item: QueueItem = {
        id: t.hash.toLowerCase(),
        name: t.name,
        sizeBytes: t.size,
        downloadedBytes: t.completed ?? Math.round(t.size * t.progress),
        progress: clamp01(t.progress),
        state: metaStalled ? 'stalled' : (STATES[t.state] ?? 'queued'),
      };
      if (t.eta >= 0 && t.eta < 8640000) item.etaSeconds = t.eta;
      if (t.save_path) item.savePath = t.save_path;
      if (t.content_path) item.contentPath = t.content_path;
      if (t.category) item.category = t.category;
      if (t.ratio !== undefined) item.ratio = t.ratio;
      if (t.seeding_time !== undefined && t.seeding_time >= 0) item.seedingSeconds = t.seeding_time;
      if (t.dlspeed !== undefined && t.dlspeed > 0) item.downloadSpeedBps = Math.round(t.dlspeed);
      if (t.upspeed !== undefined && t.upspeed > 0) item.uploadSpeedBps = Math.round(t.upspeed);
      if (t.num_seeds !== undefined && t.num_seeds >= 0) item.seeders = t.num_seeds;
      if (t.num_leechs !== undefined && t.num_leechs >= 0) item.leechers = t.num_leechs;
      if (t.state === 'moving') item.stage = 'moving';
      else if (isMetaDl) item.stage = 'metadata';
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

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    if (limitKbps > 0) {
      // Read the user's own global limit (bytes/s, 0 = unlimited) so release can put it back.
      const before = limited
        ? await this.call('transfer/downloadLimit').then(async (r) => Math.round(Number((await r.text()).trim()) / 1024)).catch(() => undefined)
        : undefined;
      await this.call('transfer/setDownloadLimit', {
        method: 'POST',
        body: new URLSearchParams({ limit: String(limited ? limitKbps * 1024 : Math.max(0, restoreKbps) * 1024) }),
      });
      return Number.isFinite(before) && before! >= 0 ? before : undefined;
    }
    const mode = Number((await (await this.call('transfer/speedLimitsMode')).text()).trim());
    if ((mode === 1) !== limited) {
      await this.call('transfer/toggleSpeedLimitsMode', { method: 'POST' });
    }
    return undefined;
  }

  /** Pauses/stops or resumes/starts torrents using the right endpoint for qBittorrent v4 (<2.11) vs v5 (>=2.11). */
  async setPaused(id: string, paused: boolean): Promise<void> {
    const apiVer = await this.getWebApiVersion();
    const isV5 = Boolean(apiVer && gteVersion(apiVer, [2, 11, 0]));
    const endpoint = paused ? (isV5 ? 'torrents/stop' : 'torrents/pause') : (isV5 ? 'torrents/start' : 'torrents/resume');
    await this.call(endpoint, { method: 'POST', body: new URLSearchParams({ hashes: id }) });
  }
}
