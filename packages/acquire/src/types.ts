import type { FetchFn } from './http.ts';

export type Protocol = 'torrent' | 'usenet' | 'soulseek';

export interface IndexerRelease {
  guid: string;
  title: string;
  downloadUrl: string;
  infoUrl?: string;
  sizeBytes?: number;
  publishedAt?: Date;
  /** Feed-level `<pubDate>` (distinct from `usenetdate`, used for monotonic RSS cursoring). */
  feedPubDate?: Date;
  protocol: Protocol;
  seeders?: number;
  leechers?: number;
  peers?: number;
  grabs?: number;
  filesCount?: number;
  infoHash?: string;
  categories: number[];
  indexer: string;
  indexerId?: string | null;
  imdbId?: string;
  tvdbId?: number;
  tmdbId?: number;
  tvmazeId?: number;
  /** Per-release Hit-and-Run minimum seed ratio advertised by Torznab (`minimumratio`). */
  minimumRatio?: number;
  /** Per-release Hit-and-Run minimum seed time in minutes (converted from Torznab `minimumseedtime` seconds). */
  minimumSeedTimeMinutes?: number;
  /** True when a Newznab indexer flags the NZB archive as password-protected (`password=1`). */
  passwordProtected?: boolean;
  /** Tracker flags: freeleech, halfleech, doubleupload, internal, scene, ... */
  flags?: string[];
}

export type QueueState = 'queued' | 'downloading' | 'paused' | 'seeding' | 'completed' | 'failed' | 'stalled';

export interface QueueItem {
  id: string;
  name: string;
  sizeBytes: number;
  downloadedBytes: number;
  progress: number;
  etaSeconds?: number;
  state: QueueState;
  savePath?: string;
  /** Exact path to the downloaded file or root folder on the client's filesystem (avoids doubling savePath + name). */
  contentPath?: string;
  category?: string;
  ratio?: number;
  seedingSeconds?: number;
  trackerError?: string;
  errorMessage?: string;
  /** Live download throughput in bytes/sec when reported by the client. */
  downloadSpeedBps?: number;
  /** Live upload throughput in bytes/sec when reported by the client. */
  uploadSpeedBps?: number;
  /** Connected/known seeders for torrent items. */
  seeders?: number;
  /** Connected/known leechers for torrent items. */
  leechers?: number;
  /** Client post-processing stage (e.g. verifying, repairing, extracting, moving). */
  stage?: string;
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info';

export interface ClientDiagnostic {
  code: string;
  severity: DiagnosticSeverity;
  title: string;
  detail: string;
  suggestion?: string;
}

export interface ClientInfo {
  version?: string;
  apiVersion?: string;
  /** Resolved remote download directories this client writes completed files into (default + category + move_completed). */
  downloadDirs: string[];
  defaultDownloadDir?: string;
  categoryDownloadDir?: string;
  /** Resolved remote download directory per category name (for multi-category setups). */
  categoryDirs?: Record<string, string>;
  /** Remote temporary / in-progress download directory (e.g. qBit temp_path, SAB download_dir, NZBGet InterDir, Transmission incomplete-dir). */
  incompleteDownloadDir?: string;
  freeSpaceBytes?: number;
  paused?: boolean;
  categories?: string[];
  diagnostics: ClientDiagnostic[];
}

/** Normalizes a single category string or array of category strings into a deduplicated non-empty list. */
export function normalizeCategoryList(category?: string | string[]): string[] {
  const raw = Array.isArray(category) ? category : category ? [category] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export type TestResult =
  | { ok: true; version?: string; warnings?: ClientDiagnostic[]; info?: ClientInfo }
  | { ok: false; error: string; code?: string; hint?: string };

export interface AddRequest {
  url?: string;
  torrentFile?: Uint8Array;
  nzbFile?: Uint8Array;
  /** File name for uploaded NZBs (defaults to "release.nzb"). */
  name?: string;
  category?: string;
  savePath?: string;
  paused?: boolean;
  /** Optional per-grab seed ratio limit (torrent clients that support per-torrent limits). */
  seedRatioLimit?: number;
  /** Optional per-grab seed time limit in minutes (torrent clients that support per-torrent limits). */
  seedTimeMinutes?: number;
  /** Optional priority (-1 low, 0 normal, 1 high). */
  priority?: -1 | 0 | 1;
  /** Optional tags to attach on clients that support tagging (e.g. qBittorrent). */
  tags?: string[];
}

export interface DownloadClient {
  readonly protocol: Protocol;
  test(category?: string): Promise<TestResult>;
  /** Deeply inspects client configuration, download directories, free space, and misconfiguration warnings. */
  inspect?(category?: string | string[]): Promise<ClientInfo>;
  add(req: AddRequest): Promise<{ id: string }>;
  list(category?: string): Promise<QueueItem[]>;
  remove(id: string, deleteData: boolean): Promise<void>;
  /**
   * Engage or release bandwidth throttling (e.g. while media playback is active). Engaging a speed cap returns the
   * client's own download limit from before the change (KB/s, 0 = unlimited); pass it back as `restoreKbps` on
   * release to put it back. Releasing without it means unlimited. Alt-speed modes return undefined.
   */
  setThrottle?(limited: boolean, limitKbps?: number, restoreKbps?: number): Promise<number | undefined>;
  /** Inspect tracker statuses for a torrent hash (for detecting unregistered/failing trackers). */
  trackers?(id: string): Promise<{ url: string; working: boolean; message?: string }[]>;
  /** Change the category of an existing download (e.g. post-import category switching). */
  setCategory?(id: string, category: string): Promise<void>;
}

export interface ClientSettings {
  /** Base URL of the client, e.g. http://nas:8080. */
  url: string;
  username?: string;
  password?: string;
  apiKey?: string;
  fetch?: FetchFn;
}

/** Runs a version probe and maps any thrown error to `{ ok: false }`. */
export async function runTest(probe: () => Promise<string | undefined>): Promise<TestResult> {
  try {
    const version = await probe();
    return version ? { ok: true, version } : { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}
