import type { FetchFn } from './http.ts';

export type Protocol = 'torrent' | 'usenet' | 'soulseek';

export interface IndexerRelease {
  guid: string;
  title: string;
  downloadUrl: string;
  infoUrl?: string;
  sizeBytes?: number;
  publishedAt?: Date;
  protocol: Protocol;
  seeders?: number;
  peers?: number;
  grabs?: number;
  infoHash?: string;
  categories: number[];
  indexer: string;
  indexerId?: string | null;
  imdbId?: string;
  tvdbId?: number;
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
  category?: string;
  ratio?: number;
  seedingSeconds?: number;
  trackerError?: string;
  errorMessage?: string;
}

export type TestResult = { ok: true; version?: string } | { ok: false; error: string };

export interface AddRequest {
  url?: string;
  torrentFile?: Uint8Array;
  nzbFile?: Uint8Array;
  /** File name for uploaded NZBs (defaults to "release.nzb"). */
  name?: string;
  category?: string;
  savePath?: string;
  paused?: boolean;
}

export interface DownloadClient {
  readonly protocol: Protocol;
  test(): Promise<TestResult>;
  add(req: AddRequest): Promise<{ id: string }>;
  list(category?: string): Promise<QueueItem[]>;
  remove(id: string, deleteData: boolean): Promise<void>;
  /** Engage or release bandwidth throttling (e.g. while media playback is active). */
  setThrottle?(limited: boolean, limitKbps?: number): Promise<void>;
  /** Inspect tracker statuses for a torrent hash (for detecting unregistered/failing trackers). */
  trackers?(id: string): Promise<{ url: string; working: boolean; message?: string }[]>;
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
