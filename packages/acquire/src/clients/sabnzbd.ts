import { isRemoteAbsolute, joinRemotePath, joinUrl, send, type FetchFn } from '../http.ts';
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

interface SabQueueSlot {
  nzo_id: string;
  filename: string;
  cat?: string;
  mb: string;
  mbleft: string;
  percentage: string;
  status: string;
  timeleft?: string;
  labels?: string[];
}

interface SabQueueResponse {
  queue: {
    slots: SabQueueSlot[];
    paused?: boolean;
    kbpersec?: string;
    diskspace1?: string;
    diskspace2?: string;
    diskspacetotal2?: string;
    have_warnings?: string;
    speedlimit?: string;
    speedlimit_abs?: string;
  };
}

interface SabHistorySlot {
  nzo_id: string;
  name: string;
  category?: string;
  bytes: number;
  status: string;
  fail_message?: string;
  storage?: string;
}

interface SabConfigResponse {
  config?: {
    misc?: {
      complete_dir?: string;
      download_dir?: string;
      history_retention?: string | number;
      history_retention_option?: string;
      history_retention_number?: number;
      pause_on_pwrar?: number | string;
      action_on_unwanted_extensions?: number | string;
      bandwidth_max?: string;
      pre_check?: number | boolean;
      direct_unpack?: number | boolean;
    };
    categories?: {
      name: string;
      dir?: string;
      pp?: string;
      script?: string;
      priority?: number;
    }[];
    servers?: {
      name?: string;
      host?: string;
      enable?: number | boolean;
    }[];
  };
}

interface SabWarningsResponse {
  warnings?: { type?: string; text?: string; time?: number }[];
}

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;
const LOW_SPACE_BYTES = GB;

/** Internal marker for SABnzbd JSON application-level rejections (distinct from HTTP, transport, parse, or auth failures). */
class SabApiRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SabApiRejectedError';
  }
}

function parseTimeLeft(s?: string): number | undefined {
  if (!s) return undefined;
  // "1:02:03:04" (d:h:m:s) or "02:03:04"
  const parts = s.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return undefined;
  const secs = parts.reduce((acc, p, i) => acc + p * [1, 60, 3600, 86400][parts.length - 1 - i]!, 0);
  return secs > 0 ? secs : undefined;
}

function queueState(status: string): QueueState {
  if (status === 'Paused') return 'paused';
  if (status === 'Downloading' || status === 'Fetching' || status === 'Grabbing' || status === 'Checking') return 'downloading';
  return 'queued'; // Queued, Propagating, Idle
}

/** Queue labels on a paused job that mean the release itself is bad (SABnzbd translates these; English UI only). */
const FAIL_LABELS = new Set(['ENCRYPTED', 'TOO LARGE', 'UNWANTED', 'DUPLICATE']);

function historyState(status: string): QueueState {
  if (status === 'Completed') return 'completed';
  if (status === 'Failed') return 'failed';
  return 'downloading'; // post-processing: Verifying, Repairing, Extracting, Moving, Running, Queued, QuickCheck
}

function resolveCategoryDir(completeDir: string | undefined, catDir: string | undefined): { path?: string; noJobDir: boolean } {
  const raw = (catDir ?? '').trim();
  const noJobDir = raw.endsWith('*');
  const cleaned = noJobDir ? raw.slice(0, -1).trim() : raw;
  if (!cleaned) return { path: completeDir, noJobDir };
  if (isRemoteAbsolute(cleaned)) return { path: cleaned, noJobDir };
  if (!completeDir) return { path: cleaned, noJobDir };
  return { path: joinRemotePath(completeDir, cleaned), noJobDir };
}

/** SABnzbd API client (api key in query string, JSON output). */
export class SabnzbdClient implements DownloadClient {
  readonly protocol = 'usenet';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    this.endpoint = joinUrl(settings.url, '/api');
  }

  private async diagnoseAuthError(): Promise<string> {
    const key = this.settings.apiKey ?? '';
    if (!key) return 'API key rejected';
    try {
      const qs = new URLSearchParams({ mode: 'auth', key, output: 'json' });
      const res = await send(this.fetchFn, `${this.endpoint}?${qs}`);
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { auth?: string } | null;
        if (body?.auth === 'nzbkey') {
          return 'You entered SABnzbd’s NZB Key instead of the full API Key — copy the API Key from SABnzbd → Config → General';
        }
      }
    } catch {
      // Ignore diagnostic fallback failures and surface standard auth error.
    }
    return 'API key rejected';
  }

  private async api<T>(params: Record<string, string>, body?: FormData): Promise<T> {
    const qs = new URLSearchParams({ ...params, apikey: this.settings.apiKey ?? '', output: 'json' });
    const res = await send(this.fetchFn, `${this.endpoint}?${qs}`, body ? { method: 'POST', body } : {});
    if (res.status === 401 || res.status === 403) throw new Error(await this.diagnoseAuthError());
    if (!res.ok) throw new Error(`SABnzbd returned HTTP ${res.status}`);
    const text = await res.text();
    let json: T & { status?: boolean; error?: string };
    try {
      json = JSON.parse(text);
    } catch {
      // Old versions answer errors in plain text, e.g. "error: API Key Incorrect".
      if (/api key/i.test(text)) throw new Error(await this.diagnoseAuthError());
      const cleaned = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      throw new Error(cleaned || 'SABnzbd returned an invalid non-JSON response');
    }
    if (json.status === false || json.error) {
      const msg = json.error ?? 'SABnzbd rejected the request';
      if (/api key/i.test(msg)) throw new Error(await this.diagnoseAuthError());
      throw new SabApiRejectedError(msg);
    }
    return json;
  }

  test(): Promise<TestResult> {
    return runTest(async () => {
      const { version } = await this.api<{ version: string }>({ mode: 'version' });
      await this.api({ mode: 'queue', limit: '1' }); // version doesn't need a key; this does
      return version;
    });
  }

  async inspect(category?: string | string[]): Promise<ClientInfo> {
    const { version } = await this.api<{ version: string }>({ mode: 'version' });
    const [queueRes, cfgRes, warnRes] = await Promise.all([
      this.api<SabQueueResponse>({ mode: 'queue', limit: '1' }),
      this.api<SabConfigResponse>({ mode: 'get_config' }).catch(() => null),
      this.api<SabWarningsResponse>({ mode: 'warnings' }).catch(() => null),
    ]);

    const diagnostics: ClientDiagnostic[] = [];
    const misc = cfgRes?.config?.misc;
    const categories = cfgRes?.config?.categories ?? [];
    const servers = cfgRes?.config?.servers;

    const defaultDownloadDir = misc?.complete_dir?.trim() || undefined;
    const categoryNames = categories.map((c) => c.name).filter((n) => n && n !== '*');

    // History retention check (SABnzbd 4.3+ split option/number + legacy <4.3 negative integer).
    if (misc) {
      const retOpt = (misc.history_retention_option ?? '').toLowerCase();
      const retNum = Number(misc.history_retention_number ?? 0);
      const legacyRet = misc.history_retention !== undefined && String(misc.history_retention).trim() !== ''
        ? Number(misc.history_retention)
        : NaN;

      if (retOpt === 'all-delete' || retOpt === 'all-archive' || (!retOpt && Number.isFinite(legacyRet) && legacyRet < 0)) {
        const modeLabel = retOpt === 'all-archive' ? 'Archive all jobs' : 'Delete all jobs';
        diagnostics.push({
          code: 'sab-history-auto-delete',
          severity: 'error',
          title: 'SABnzbd is set to remove completed downloads from history immediately',
          detail: `SABnzbd’s History Retention is set to “${modeLabel}”. Completed downloads vanish from SABnzbd’s history before Muse can poll and import them.`,
          suggestion: 'In SABnzbd → Config → Switches → Post-Processing, set History Retention to “Keep all jobs” (or at least 7 days).',
        });
      } else if ((retOpt === 'number-delete' || retOpt === 'number-archive') && retNum > 0 && retNum <= 10) {
        diagnostics.push({
          code: 'sab-history-retention-low',
          severity: 'warning',
          title: `SABnzbd only keeps the last ${retNum} completed downloads in history`,
          detail: 'If several downloads finish at once (for example a season pack or album batch), older jobs can be purged before Muse imports them.',
          suggestion: 'Increase History Retention to at least 50 jobs or “Keep all jobs” in SABnzbd → Config → Switches.',
        });
      }

      if (Number(misc.pause_on_pwrar) === 1) {
        diagnostics.push({
          code: 'sab-pause-on-pwrar',
          severity: 'warning',
          title: 'SABnzbd pauses password-protected archives instead of failing them',
          detail: 'When a password-protected Usenet spam release is grabbed, SABnzbd pauses it in the queue instead of failing it so Muse can automatically try another release.',
          suggestion: 'In SABnzbd → Config → Switches, change “Action when encrypted RAR is downloaded” to “Abort”.',
        });
      }

      if (Number(misc.action_on_unwanted_extensions) === 1) {
        diagnostics.push({
          code: 'sab-pause-unwanted-ext',
          severity: 'info',
          title: 'SABnzbd pauses downloads with unwanted extensions instead of aborting',
          detail: 'Paused jobs stay stuck in the queue until handled manually. Setting the action to “Abort” lets Muse automatically blocklist and grab a replacement.',
        });
      }
    }

    // Servers check.
    if (Array.isArray(servers) && !servers.some((s) => Number(s.enable ?? 0) === 1 && Boolean(s.host?.trim()))) {
      diagnostics.push({
        code: 'sab-no-servers',
        severity: 'error',
        title: 'SABnzbd has no enabled Usenet servers',
        detail: 'No active Usenet news server is configured in SABnzbd, so downloads cannot start.',
        suggestion: 'Add and enable at least one Usenet provider in SABnzbd → Config → Servers.',
      });
    }

    // Category & path resolution (supports one or many configured categories).
    const requestedCats = normalizeCategoryList(category);
    const defaultCat = categories.find((c) => c.name === '*');
    const categoryDirs: Record<string, string> = {};
    const resolvedCategoryDirs: string[] = [];

    for (const c of categories) {
      if (!c.name || c.name === '*') continue;
      const res = resolveCategoryDir(defaultDownloadDir, c.dir || defaultCat?.dir);
      if (res.path) categoryDirs[c.name] = res.path;
    }

    if (requestedCats.length > 0 && categories.length > 0) {
      for (const catName of requestedCats) {
        const hit = categories.find((c) => c.name.toLowerCase() === catName.toLowerCase());
        if (!hit) {
          diagnostics.push({
            code: 'sab-category-missing',
            severity: 'warning',
            title: `Category “${catName}” does not exist in SABnzbd`,
            detail: `SABnzbd silently moves unknown categories into Default (“*”), which means Muse’s category filter (“${catName}”) can miss completed downloads.`,
            suggestion: `Create a “${catName}” category in SABnzbd → Config → Categories (or match an existing category name in Muse).`,
          });
          const fallbackPath = resolveCategoryDir(defaultDownloadDir, defaultCat?.dir).path;
          if (fallbackPath) resolvedCategoryDirs.push(fallbackPath);
        } else {
          const res = resolveCategoryDir(defaultDownloadDir, hit.dir || defaultCat?.dir);
          if (res.path) {
            categoryDirs[hit.name] = res.path;
            resolvedCategoryDirs.push(res.path);
          }
          if (res.noJobDir) {
            diagnostics.push({
              code: 'sab-category-no-job-dir',
              severity: 'warning',
              title: `SABnzbd category “${hit.name}” unpacks without per-download subfolders`,
              detail: `The folder path for category “${hit.name}” ends with “*”, which tells SABnzbd to unpack files straight into the category folder without a per-job subfolder. Files from different downloads can mix together.`,
              suggestion: `Remove the trailing “*” from category “${hit.name}” in SABnzbd → Config → Categories.`,
            });
          }
        }
      }
    }
    const categoryDownloadDir = resolvedCategoryDirs[0];

    // Queue paused / warnings / free disk space.
    const paused = Boolean(queueRes.queue?.paused);
    if (paused) {
      diagnostics.push({
        code: 'sab-paused',
        severity: 'warning',
        title: 'SABnzbd download queue is paused',
        detail: 'SABnzbd is currently paused, so new grabs will sit in the queue until resumed.',
        suggestion: 'Resume downloads in SABnzbd.',
      });
    }

    const disk2Gb = queueRes.queue?.diskspace2 !== undefined ? Number(queueRes.queue.diskspace2) : NaN;
    const freeSpaceBytes = Number.isFinite(disk2Gb) && disk2Gb >= 0 ? Math.round(disk2Gb * GB) : undefined;
    if (freeSpaceBytes !== undefined && freeSpaceBytes < LOW_SPACE_BYTES) {
      diagnostics.push({
        code: 'sab-low-space',
        severity: 'warning',
        title: 'SABnzbd completed downloads drive is nearly full',
        detail: `Only ${disk2Gb.toFixed(2)} GB free on SABnzbd’s completed downloads disk.`,
        suggestion: 'Free up space so unpacking and post-processing don’t fail.',
      });
    }

    const activeWarnings = (warnRes?.warnings ?? []).filter((w) => w.text?.trim());
    if (activeWarnings.length > 0) {
      const sample = activeWarnings.slice(0, 3).map((w) => w.text!.trim()).join(' · ');
      diagnostics.push({
        code: 'sab-warnings',
        severity: activeWarnings.some((w) => w.type === 'ERROR') ? 'error' : 'warning',
        title: `SABnzbd has ${activeWarnings.length} active warning${activeWarnings.length === 1 ? '' : 's'}`,
        detail: sample,
        suggestion: 'Inspect and clear warnings in SABnzbd → Status & Interface Options.',
      });
    }

    const incompleteDownloadDir = misc?.download_dir?.trim() || undefined;
    const downloadDirs = [...new Set([...resolvedCategoryDirs, defaultDownloadDir].filter((d): d is string => Boolean(d)))];
    return {
      version,
      downloadDirs,
      ...(defaultDownloadDir ? { defaultDownloadDir } : {}),
      ...(categoryDownloadDir ? { categoryDownloadDir } : {}),
      ...(Object.keys(categoryDirs).length ? { categoryDirs } : {}),
      ...(incompleteDownloadDir ? { incompleteDownloadDir } : {}),
      ...(freeSpaceBytes !== undefined ? { freeSpaceBytes } : {}),
      paused,
      ...(categoryNames.length ? { categories: categoryNames } : {}),
      diagnostics,
    };
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const params: Record<string, string> = {};
    if (req.category) params.cat = req.category;
    if (req.paused) params.priority = '-2';
    else if (req.priority !== undefined) params.priority = String(req.priority);
    let out: { nzo_ids?: string[] };
    if (req.nzbFile) {
      const form = new FormData();
      form.append('name', new Blob([new Uint8Array(req.nzbFile)], { type: 'application/x-nzb' }), req.name ?? 'release.nzb');
      out = await this.api({ ...params, mode: 'addfile' }, form);
    } else if (req.url) {
      out = await this.api({ ...params, mode: 'addurl', name: req.url, ...(req.name ? { nzbname: req.name } : {}) });
    } else {
      throw new Error('An NZB URL or file is required');
    }
    const id = out.nzo_ids?.[0];
    if (!id) throw new Error('SABnzbd did not accept the NZB');
    return { id };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const trimmedCat = category?.trim();
    const isWildcardCat = trimmedCat === '*' || trimmedCat?.toLowerCase() === 'default';
    const filter: Record<string, string> = trimmedCat && !isWildcardCat ? { cat: trimmedCat } : {};
    const [{ queue }, { history }] = await Promise.all([
      this.api<SabQueueResponse>({ mode: 'queue', limit: '500', ...filter }),
      this.api<{ history: { slots: SabHistorySlot[] } }>({ mode: 'history', limit: '2000', ...filter }),
    ]);
    const queueBps = Math.max(0, Math.round((Number(queue.kbpersec) || 0) * 1024));
    let assignedSpeed = false;
    const queued = queue.slots.map((s): QueueItem => {
      const size = Math.round(Number(s.mb) * MB);
      const left = Math.round(Number(s.mbleft) * MB);
      const item: QueueItem = {
        id: s.nzo_id,
        name: s.filename,
        sizeBytes: size,
        downloadedBytes: Math.max(0, size - left),
        progress: clamp01(Number(s.percentage) / 100),
        state: queueState(s.status),
      };
      const failLabel = s.status === 'Paused' ? s.labels?.find((l) => FAIL_LABELS.has(l.trim().toUpperCase())) : undefined;
      if (failLabel) {
        item.state = 'failed';
        item.errorMessage = failLabel;
      }
      if (item.state === 'downloading' && !assignedSpeed && queueBps > 0) {
        item.downloadSpeedBps = queueBps;
        assignedSpeed = true;
      }
      const eta = parseTimeLeft(s.timeleft);
      if (eta !== undefined && item.state === 'downloading') item.etaSeconds = eta;
      if (s.cat && s.cat !== '*') item.category = s.cat;
      return item;
    });
    const done = history.slots.map((s): QueueItem => {
      const st = historyState(s.status);
      const rawStage = s.status?.trim().toLowerCase();
      const item: QueueItem = {
        id: s.nzo_id,
        name: s.name,
        sizeBytes: s.bytes,
        downloadedBytes: s.bytes,
        progress: st === 'completed' ? 1 : 0.99,
        state: st,
      };
      if (st === 'downloading' && rawStage && ['verifying', 'repairing', 'extracting', 'moving', 'running', 'fetching', 'queued', 'quickcheck'].includes(rawStage)) {
        item.stage = rawStage;
      }
      if (s.storage) {
        item.savePath = s.storage;
        // SABnzbd's `storage` already includes the completed job folder or single file — never append `name`.
        item.contentPath = s.storage;
      }
      if (s.category && s.category !== '*') item.category = s.category;
      if (s.fail_message) item.errorMessage = s.fail_message;
      return item;
    });
    const all = [...queued, ...done];
    if (isWildcardCat) {
      // Wildcard/Default category matches uncategorized jobs (where SABnzbd normalized cat to '*').
      return all.filter((i) => !i.category || i.category === '*' || i.category.toLowerCase() === 'default');
    }
    return all;
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    const params = { name: 'delete', value: id, del_files: deleteData ? '1' : '0' };
    try {
      const out = await this.api<{ nzo_ids?: string[] }>({ mode: 'queue', ...params });
      if (out.nzo_ids?.includes(id)) return;
    } catch (err) {
      // Only fall through to history delete on SABnzbd application-level rejections (e.g. status:false when the job is already in history).
      // HTTP, transport, parse, and auth errors must propagate immediately.
      if (!(err instanceof SabApiRejectedError)) throw err;
    }
    // archive=0 deletes for good; otherwise SABnzbd 4.3+ moves the job to its Archive.
    await this.api({ mode: 'history', ...params, ...(deleteData ? { archive: '0' } : {}) });
  }

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    // Queue `speedlimit_abs` is the current limit in bytes/s (0 or empty = unlimited).
    const before = limited
      ? await this.api<SabQueueResponse>({ mode: 'queue', limit: '1' }).then((r) => Number(r.queue?.speedlimit_abs) || 0).catch(() => undefined)
      : undefined;
    // SABnzbd treats `<N>K` as absolute KB/s and `0` as unlimited (works even when bandwidth_max is unset).
    const value = limited ? `${limitKbps > 0 ? limitKbps : 2000}K` : restoreKbps > 0 ? `${restoreKbps}K` : '0';
    await this.api({ mode: 'config', name: 'speedlimit', value });
    return before === undefined ? undefined : Math.max(0, Math.round(before / 1024));
  }
}
