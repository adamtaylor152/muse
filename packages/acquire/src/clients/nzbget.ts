import { basicAuth, isRemoteAbsolute, joinRemotePath, joinUrl, send, toBase64, type FetchFn } from '../http.ts';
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
  FinalDir?: string;
}

interface NgHistory {
  NZBID: number;
  Name: string;
  Category?: string;
  FileSizeLo: number;
  FileSizeHi: number;
  Status: string;
  DestDir?: string;
  FinalDir?: string;
  Kind?: string;
}

interface NgStatus {
  DownloadPaused?: boolean;
  PostPaused?: boolean;
  ScanPaused?: boolean;
  FreeDiskSpaceLo?: number;
  FreeDiskSpaceHi?: number;
  FreeDiskSpaceMB?: number;
  NewsServers?: { ID: number; Active: boolean }[];
}

interface NgConfigEntry {
  Name: string;
  Value: string;
}

const big = (lo: number, hi: number): number => hi * 2 ** 32 + (lo >>> 0);
const LOW_SPACE_BYTES = 1024 * 1024 * 1024;

function groupState(g: NgGroup): QueueState {
  if (g.Status === 'PAUSED') return 'paused';
  if (g.Status === 'QUEUED') return 'queued';
  return 'downloading'; // DOWNLOADING, FETCHING and post-processing (PP_*, UNPACKING, MOVING, ...)
}

function groupStage(status: string): string | undefined {
  switch (status) {
    case 'FETCHING': return 'fetching';
    case 'PP_QUEUED': return 'queued';
    case 'LOADING_PARS':
    case 'VERIFYING_SOURCES':
    case 'VERIFYING_REPAIRED': return 'verifying';
    case 'REPAIRING': return 'repairing';
    case 'RENAMING':
    case 'UNPACKING': return 'extracting';
    case 'MOVING': return 'moving';
    case 'EXECUTING_SCRIPT':
    case 'PP_FINISHED': return 'running';
    default: return undefined;
  }
}

const FATAL_WARNINGS = new Set(['WARNING/PASSWORD', 'WARNING/DAMAGED', 'WARNING/HEALTH', 'WARNING/REPAIRABLE', 'WARNING/URL', 'WARNING/SKIPPED']);
/** Not failures: the user deleted it, or the duplicate check found the same NZB (COPY) or a good copy (GOOD) elsewhere. */
const HIDDEN_DELETES = new Set(['DELETED/MANUAL', 'DELETED/COPY', 'DELETED/GOOD']);
const PAUSED_WARNINGS = new Set(['WARNING/SPACE']);

function historyErrorMessage(status: string): string | undefined {
  if (status.startsWith('SUCCESS')) return undefined;
  switch (status) {
    case 'WARNING/PASSWORD': return 'NZBGet: archive is password-protected';
    case 'WARNING/SPACE': return 'NZBGet: out of disk space during unpack';
    case 'WARNING/DAMAGED': return 'NZBGet: download is damaged and PAR check is set to manual';
    case 'WARNING/REPAIRABLE': return 'NZBGet: download needs PAR repair but ParRepair is disabled';
    case 'WARNING/HEALTH': return 'NZBGet: download health dropped below critical threshold';
    case 'WARNING/URL': return 'NZBGet failed to fetch the NZB URL';
    case 'FAILURE/FETCH': return 'NZBGet failed to fetch the NZB URL';
    case 'WARNING/SKIPPED': return 'NZBGet: the indexer link did not return an NZB';
    default: return `NZBGet reported ${status}`;
  }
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
    const body = (await res.json()) as { result: T; error?: { code?: number; message?: string } | null };
    if (body.error) {
      const msg = body.error.message ?? 'NZBGet rejected the request';
      if (body.error.code === 401 || /access denied/i.test(msg)) {
        throw new Error('Access denied — use NZBGet’s ControlUsername or RestrictedUsername instead of the add-only AddUsername');
      }
      throw new Error(msg);
    }
    return body.result;
  }

  test(): Promise<TestResult> {
    return runTest(() => this.rpc<string>('version'));
  }

  async inspect(category?: string | string[]): Promise<ClientInfo> {
    const version = await this.rpc<string>('version');
    // Calling `status` also verifies the account isn't NZBGet's add-only `AddUsername` (which allows `version` but denies `status`).
    const [status, configList] = await Promise.all([
      this.rpc<NgStatus>('status'),
      this.rpc<NgConfigEntry[]>('config').catch(() => null),
    ]);

    const diagnostics: ClientDiagnostic[] = [];
    const cfg = new Map<string, string>((configList ?? []).map((e) => [e.Name, e.Value]));

    const defaultDownloadDir = cfg.get('DestDir')?.trim() || undefined;
    const appendCat = (cfg.get('AppendCategoryDir') ?? 'yes').toLowerCase() !== 'no';

    // Parse Category1..N definitions.
    const catDefs = new Map<string, { name: string; destDir: string; unpack: string }>();
    for (const [key, val] of cfg) {
      const m = /^Category(\d+)\.Name$/i.exec(key);
      if (!m || !val.trim()) continue;
      const idx = m[1]!;
      catDefs.set(val.trim().toLowerCase(), {
        name: val.trim(),
        destDir: (cfg.get(`Category${idx}.DestDir`) ?? '').trim(),
        unpack: (cfg.get(`Category${idx}.Unpack`) ?? '').trim().toLowerCase(),
      });
    }
    const categoryNames = [...catDefs.values()].map((c) => c.name);

    const keepHistory = cfg.get('KeepHistory');
    if (keepHistory !== undefined && Number(keepHistory) === 0) {
      diagnostics.push({
        code: 'nzbget-keep-history-zero',
        severity: 'error',
        title: 'NZBGet has KeepHistory disabled (0 days)',
        detail: 'With KeepHistory set to 0, NZBGet immediately removes completed downloads from history before Muse can import them.',
        suggestion: 'In NZBGet → Settings → Download Queue, set KeepHistory to at least 7 days (30 recommended).',
      });
    }

    const requestedCats = normalizeCategoryList(category);
    const categoryDirs: Record<string, string> = {};
    const resolvedCategoryDirs: string[] = [];

    const resolveCategoryDestDir = (rawDestDir: string | undefined, catName: string): string | undefined => {
      const trimmed = rawDestDir?.trim() ?? '';
      if (trimmed) {
        if (isRemoteAbsolute(trimmed)) return trimmed;
        const cleanRel = trimmed.replace(/^(?:\.[\\/])+/, '');
        if (!cleanRel) return defaultDownloadDir;
        return defaultDownloadDir ? joinRemotePath(defaultDownloadDir, cleanRel) : cleanRel;
      }
      if (!defaultDownloadDir) return undefined;
      return appendCat ? joinRemotePath(defaultDownloadDir, catName) : defaultDownloadDir;
    };

    for (const c of catDefs.values()) {
      const dir = resolveCategoryDestDir(c.destDir, c.name);
      if (dir) categoryDirs[c.name] = dir;
    }

    const matchedCats: { name: string; destDir: string; unpack: string }[] = [];
    for (const catName of requestedCats) {
      const matchedCat = catDefs.get(catName.toLowerCase());
      if (configList && !matchedCat) {
        diagnostics.push({
          code: 'nzbget-category-missing',
          severity: 'warning',
          title: `Category “${catName}” is not defined in NZBGet`,
          detail: `NZBGet doesn’t have a “${catName}” category configured. Downloads may land in the default folder or lose their category.`,
          suggestion: `Create category “${catName}” in NZBGet → Settings → Categories.`,
        });
      }
      if (matchedCat) matchedCats.push(matchedCat);
      const dir = resolveCategoryDestDir(matchedCat?.destDir, matchedCat?.name ?? catName);
      if (dir) {
        categoryDirs[matchedCat?.name ?? catName] = dir;
        resolvedCategoryDirs.push(dir);
      }
    }
    const categoryDownloadDir = resolvedCategoryDirs[0];

    const globalUnpack = (cfg.get('Unpack') ?? 'yes').toLowerCase();
    const anyUnpackDisabled = matchedCats.length > 0
      ? matchedCats.some((c) => (c.unpack || globalUnpack) === 'no')
      : globalUnpack === 'no';
    if (anyUnpackDisabled) {
      diagnostics.push({
        code: 'nzbget-unpack-disabled',
        severity: 'warning',
        title: 'NZBGet automatic unpacking is disabled',
        detail: 'NZBGet is configured with Unpack=no. Completed Usenet downloads may stay packed in RAR/7z archives.',
        suggestion: 'Enable Unpack in NZBGet → Settings → Unpack (or rely on Muse’s auto-unpack).',
      });
    }

    const healthCheck = (cfg.get('HealthCheck') ?? '').toLowerCase();
    if (healthCheck === 'pause') {
      diagnostics.push({
        code: 'nzbget-health-pause',
        severity: 'warning',
        title: 'NZBGet pauses unhealthy downloads instead of deleting them',
        detail: 'HealthCheck is set to “Pause”, which leaves broken Usenet releases stuck in the queue instead of failing them so Muse can grab a working replacement.',
        suggestion: 'Set HealthCheck to “Delete” in NZBGet → Settings → Check and Repair.',
      });
    }

    const parCheck = (cfg.get('ParCheck') ?? '').toLowerCase();
    const parRepair = (cfg.get('ParRepair') ?? '').toLowerCase();
    if (parCheck === 'manual' || parRepair === 'no') {
      diagnostics.push({
        code: 'nzbget-par-disabled',
        severity: 'warning',
        title: 'NZBGet automatic PAR repair is disabled',
        detail: `ParCheck is “${parCheck || 'auto'}” and ParRepair is “${parRepair || 'yes'}”. Damaged Usenet articles won’t be repaired automatically.`,
        suggestion: 'Set ParCheck=Auto and ParRepair=Yes in NZBGet → Settings → Check and Repair.',
      });
    }

    if (Array.isArray(status.NewsServers) && !status.NewsServers.some((s) => s.Active)) {
      diagnostics.push({
        code: 'nzbget-no-servers',
        severity: 'error',
        title: 'NZBGet has no active news servers',
        detail: 'No enabled Usenet server is configured in NZBGet, so downloads cannot start.',
        suggestion: 'Enable at least one Usenet server in NZBGet → Settings → News-Servers.',
      });
    }

    const paused = Boolean(status.DownloadPaused || status.PostPaused);
    if (paused) {
      diagnostics.push({
        code: 'nzbget-paused',
        severity: 'warning',
        title: status.DownloadPaused ? 'NZBGet downloads are paused' : 'NZBGet post-processing is paused',
        detail: status.DownloadPaused
          ? 'NZBGet’s download queue is paused, so new grabs will wait until resumed.'
          : 'NZBGet’s post-processor is paused, so finished downloads won’t unpack or complete for import.',
        suggestion: 'Resume NZBGet from its web interface.',
      });
    }

    const freeSpaceBytes = typeof status.FreeDiskSpaceLo === 'number' && typeof status.FreeDiskSpaceHi === 'number'
      ? big(status.FreeDiskSpaceLo, status.FreeDiskSpaceHi)
      : typeof status.FreeDiskSpaceMB === 'number' && status.FreeDiskSpaceMB >= 0
        ? status.FreeDiskSpaceMB * 1024 * 1024
        : undefined;
    if (freeSpaceBytes !== undefined && freeSpaceBytes < LOW_SPACE_BYTES) {
      diagnostics.push({
        code: 'nzbget-low-space',
        severity: 'warning',
        title: 'NZBGet destination drive is nearly full',
        detail: `Only ${Math.round(freeSpaceBytes / (1024 * 1024))} MB free on NZBGet’s DestDir disk.`,
        suggestion: 'Free up space so unpacking and post-processing don’t fail.',
      });
    }

    const incompleteDownloadDir = cfg.get('InterDir')?.trim() || undefined;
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
    const content = req.nzbFile ? toBase64(req.nzbFile) : req.url;
    if (!content) throw new Error('An NZB URL or file is required');
    const filename = req.name ?? (req.nzbFile ? 'release.nzb' : '');
    const priority = req.priority === -1 ? -50 : req.priority === 1 ? 50 : 0;
    // append(NZBFilename, Content, Category, Priority, AddToTop, AddPaused, DupeKey, DupeScore, DupeMode, PPParameters)
    const id = await this.rpc<number>('append', [filename, content, req.category ?? '', priority, false, Boolean(req.paused), '', 0, 'SCORE', []]);
    if (!(id > 0)) throw new Error('NZBGet did not accept the NZB');
    return { id: String(id) };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const [groups, history] = await Promise.all([this.rpc<NgGroup[]>('listgroups', [0]), this.rpc<NgHistory[]>('history', [false])]);
    const queued = groups.map((g): QueueItem => {
      const size = big(g.FileSizeLo, g.FileSizeHi);
      const left = big(g.RemainingSizeLo, g.RemainingSizeHi);
      // RemainingSize counts paused files (usually par2 recovery blocks NZBGet only fetches if repair needs them).
      const paused = big(g.PausedSizeLo ?? 0, g.PausedSizeHi ?? 0);
      const wanted = Math.max(0, size - paused);
      const item: QueueItem = {
        id: String(g.NZBID),
        name: g.NZBName,
        sizeBytes: size,
        downloadedBytes: Math.max(0, size - left),
        progress: clamp01(wanted > 0 ? (size - left) / wanted : 0),
        state: groupState(g),
      };
      const stage = groupStage(g.Status);
      if (stage) item.stage = stage;
      if (g.Category) item.category = g.Category;
      const dir = g.FinalDir?.trim() || g.DestDir?.trim();
      if (dir) item.savePath = dir;
      return item;
    });
    const done = history
      .filter((h) => {
        const kind = h.Kind ?? 'NZB';
        // DELETED/HEALTH, /BAD and /DUPE are failures Muse must see to blocklist and move on; the hidden deletes are not.
        if (HIDDEN_DELETES.has(h.Status)) return false;
        if (kind === 'NZB') return true;
        // Surface failed URL fetches (broken link, or WARNING/SKIPPED: the link returned something other than an NZB).
        return kind === 'URL' && (h.Status.startsWith('FAILURE') || h.Status === 'WARNING/SKIPPED');
      })
      .map((h): QueueItem => {
        const size = big(h.FileSizeLo, h.FileSizeHi);
        const failed = h.Status.startsWith('FAILURE') || h.Status.startsWith('DELETED') || FATAL_WARNINGS.has(h.Status);
        // WARNING/SPACE is an operator disk-full pause, NOT a bad release (don't auto-blocklist it!).
        const pausedWarn = PAUSED_WARNINGS.has(h.Status);
        const item: QueueItem = {
          id: String(h.NZBID),
          name: h.Name,
          sizeBytes: size,
          downloadedBytes: size,
          progress: pausedWarn ? 0.99 : 1,
          state: failed ? 'failed' : pausedWarn ? 'paused' : 'completed',
        };
        if (h.Category) item.category = h.Category;
        const dir = h.FinalDir?.trim() || h.DestDir?.trim();
        if (dir) {
          item.savePath = dir;
          // NZBGet's FinalDir / DestDir already includes the NZB job subfolder — never append `Name`.
          item.contentPath = dir;
        }
        const err = historyErrorMessage(h.Status);
        if (err) item.errorMessage = err;
        return item;
      });
    const all = [...queued, ...done];
    return category ? all.filter((i) => i.category?.toLowerCase() === category.toLowerCase()) : all;
  }

  async remove(id: string, deleteData: boolean): Promise<void> {
    const nzbId = Number(id);
    if (!Number.isInteger(nzbId) || nzbId <= 0) throw new Error(`Invalid NZBGet download ID: ${id}`);
    const ids = [nzbId];
    const inQueue = (await this.rpc<NgGroup[]>('listgroups', [0])).some((g) => g.NZBID === nzbId);
    const command = inQueue ? (deleteData ? 'GroupFinalDelete' : 'GroupDelete') : deleteData ? 'HistoryFinalDelete' : 'HistoryDelete';
    if (!(await this.rpc<boolean>('editqueue', [command, '', ids]))) throw new Error('NZBGet could not remove the download');
  }

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    // `rate` takes KB/s (0 = unlimited); `status.DownloadLimit` reports the current limit in bytes/s.
    const before = limited ? await this.rpc<{ DownloadLimit?: number }>('status').then((st) => st.DownloadLimit).catch(() => undefined) : undefined;
    await this.rpc('rate', [limited ? (limitKbps > 0 ? limitKbps : 2000) : Math.max(0, restoreKbps)]);
    return typeof before === 'number' ? Math.max(0, Math.round(before / 1024)) : undefined;
  }
}
