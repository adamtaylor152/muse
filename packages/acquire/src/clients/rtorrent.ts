import { basicAuth, buildDigestAuthHeader, joinRemotePath, send, type FetchFn } from '../http.ts';
import { resolveTorrent } from '../torrent.ts';
import {
  clamp01,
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
import { decodeResponse, encodeCall, type XmlRpcValue } from '../xmlrpc.ts';

const FIELDS = [
  'd.hash=',
  'd.name=',
  'd.size_bytes=',
  'd.completed_bytes=',
  'd.down.rate=',
  'd.is_open=',
  'd.is_active=',
  'd.complete=',
  'd.directory=',
  'd.custom1=',
  'd.ratio=',
  'd.message=',
  'd.peers_complete=',
  'd.hashing=',
  'd.timestamp.finished=',
  'd.base_path=',
  'd.is_multi_file=',
  'd.up.rate=',
  'd.is_meta=',
];

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** rTorrent XML-RPC client (SCGI exposed over HTTP, e.g. ruTorrent's /RPC2; supports HTTP Basic & Digest auth). */
export class RTorrentClient implements DownloadClient {
  readonly protocol = 'torrent';
  private readonly endpoint: string;
  private readonly settings: ClientSettings;
  private readonly fetchFn: FetchFn;
  private useDigest = false;

  constructor(settings: ClientSettings) {
    this.settings = settings;
    this.fetchFn = settings.fetch ?? fetch;
    const u = new URL(settings.url);
    if (u.pathname === '/' || u.pathname === '') u.pathname = '/RPC2';
    this.endpoint = u.toString();
  }

  private async call(method: string, ...params: XmlRpcValue[]): Promise<XmlRpcValue> {
    const body = encodeCall(method, params);
    const initialHeaders: Record<string, string> = {
      'content-type': 'text/xml',
      ...(this.useDigest ? {} : basicAuth(this.settings.username, this.settings.password)),
    };
    let res = await send(this.fetchFn, this.endpoint, {
      method: 'POST',
      headers: initialHeaders,
      body,
    });
    // Support HTTP Digest authentication (common on seedboxes / Nginx reverse proxies).
    if (res.status === 401 && (this.settings.username || this.settings.password)) {
      const challenge = res.headers.get('www-authenticate') ?? '';
      if (/^digest\s+/i.test(challenge)) {
        this.useDigest = true;
        const u = new URL(this.endpoint);
        const digest = buildDigestAuthHeader(challenge, {
          method: 'POST',
          uri: `${u.pathname}${u.search}`,
          username: this.settings.username ?? '',
          password: this.settings.password ?? '',
        });
        if (digest) {
          res = await send(this.fetchFn, this.endpoint, {
            method: 'POST',
            headers: { 'content-type': 'text/xml', authorization: digest },
            body,
          });
        }
      }
    }
    if (res.status === 401 || res.status === 403) throw new Error('Wrong username or password');
    if (!res.ok) throw new Error(`rTorrent returned HTTP ${res.status}`);
    return decodeResponse(await res.text());
  }

  test(): Promise<TestResult> {
    return runTest(async () => String(await this.call('system.client_version')));
  }

  async inspect(): Promise<ClientInfo> {
    const version = String(await this.call('system.client_version'));
    const [apiVersion, defaultDir] = await Promise.all([
      this.call('system.api_version').then(String).catch(() => undefined),
      this.call('directory.default').then((v) => String(v).trim() || undefined).catch(() => undefined),
    ]);
    const diagnostics: ClientDiagnostic[] = [];
    if (/\/plugins\/httprpc\/action\.php/i.test(this.endpoint)) {
      diagnostics.push({
        code: 'rtorrent-httprpc-url',
        severity: 'warning',
        title: 'URL points to ruTorrent’s httprpc plugin instead of XML-RPC',
        detail: 'ruTorrent’s /plugins/httprpc/action.php uses custom POST modes and may block standard XML-RPC calls.',
        suggestion: 'Point Muse to your webserver’s SCGI XML-RPC endpoint (usually /RPC2).',
      });
    }
    diagnostics.push({
      code: 'rtorrent-no-remote-delete',
      severity: 'info',
      title: 'rTorrent XML-RPC removes torrents without deleting files',
      detail: 'rTorrent’s d.erase XML-RPC call removes only the torrent entry. When Muse removes a torrent with its data, it deletes the files itself when a remote path mapping covers the download folder.',
    });
    return {
      version,
      ...(apiVersion ? { apiVersion } : {}),
      downloadDirs: defaultDir ? [defaultDir] : [],
      ...(defaultDir ? { defaultDownloadDir: defaultDir } : {}),
      diagnostics,
    };
  }

  /** Retries post-load XML-RPC calls briefly because rTorrent registers `load.normal`/`load.raw` hashes asynchronously. */
  private async callAfterLoad(method: string, ...params: XmlRpcValue[]): Promise<XmlRpcValue> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        return await this.call(method, ...params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/could not find info-hash|-501/i.test(msg)) throw err;
        lastErr = err;
        await new Promise((r) => setTimeout(r, Math.min(50 * (attempt + 1), 250)));
      }
    }
    throw lastErr;
  }

  async add(req: AddRequest): Promise<{ id: string }> {
    const src = await resolveTorrent(req, this.fetchFn);
    const hash = src.hash.toUpperCase();
    // Always load paused first and apply category/directory via typed XML-RPC <string> calls so untrusted paths
    // or categories can never be parsed as rTorrent command syntax (preventing command injection).
    if (src.kind === 'magnet') await this.call('load.normal', '', src.uri);
    else await this.call('load.raw', '', src.data);

    let firstPostLoad = true;
    const postCall = (method: string, ...params: XmlRpcValue[]) => {
      if (firstPostLoad) {
        firstPostLoad = false;
        return this.callAfterLoad(method, ...params);
      }
      return this.call(method, ...params);
    };

    try {
      if (req.category) await postCall('d.custom1.set', hash, encodeURIComponent(req.category));
      if (req.savePath) {
        try {
          await postCall('d.directory.set', hash, req.savePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Duplicate torrent already open/seeding cannot change directory; treat as non-fatal.
          if (!/cannot change directory on an open download/i.test(msg)) throw err;
        }
      }
      if (!req.paused) await postCall('d.start', hash);
    } catch (err) {
      await this.call('d.erase', hash).catch(() => undefined);
      throw err;
    }
    return { id: src.hash };
  }

  async list(category?: string): Promise<QueueItem[]> {
    const rows = (await this.call('d.multicall2', '', 'main', ...FIELDS)) as XmlRpcValue[][];
    const nowSec = Math.floor(Date.now() / 1000);
    const items = rows.map(([hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers, hashing, finishedAt, basePath, isMultiFile, upRate, isMeta]) => {
      // A magnet still fetching metadata reports the tiny metadata size, not the payload's.
      const meta = Number(isMeta) === 1;
      const sizeBytes = meta ? 0 : Number(size);
      const downloaded = meta ? 0 : Number(done);
      const downRate = Number(rate);
      const uploadRate = upRate !== undefined ? Number(upRate) : 0;
      let state: QueueState;
      if (Number(hashing) > 0) state = 'queued';
      else if (meta) state = Number(open) === 1 && Number(active) === 1 ? 'downloading' : 'paused';
      else if (Number(complete) === 1) state = Number(active) === 1 ? 'seeding' : 'completed';
      else if (Number(open) !== 1 || Number(active) !== 1) state = 'paused';
      else state = downRate === 0 && Number(peers) === 0 ? 'stalled' : 'downloading';
      const item: QueueItem = {
        id: String(hash).toLowerCase(),
        name: String(name),
        sizeBytes,
        downloadedBytes: downloaded,
        progress: clamp01(sizeBytes > 0 ? downloaded / sizeBytes : 0),
        state,
        ratio: Number(ratio) / 1000,
      };
      if (downRate > 0) item.downloadSpeedBps = Math.round(downRate);
      if (uploadRate > 0) item.uploadSpeedBps = Math.round(uploadRate);
      if (Number.isFinite(Number(peers)) && Number(peers) >= 0) item.seeders = Number(peers);
      if (downRate > 0 && sizeBytes > downloaded) item.etaSeconds = Math.round((sizeBytes - downloaded) / downRate);
      if (meta) item.stage = 'metadata';
      if (dir) item.savePath = String(dir);
      // Safe path resolution: d.base_path is exact when open; for closed multi-file torrents d.directory already includes the root folder.
      const basePathStr = basePath !== undefined ? String(basePath).trim() : '';
      if (basePathStr) {
        item.contentPath = basePathStr;
      } else if (dir && isMultiFile !== undefined) {
        item.contentPath = Number(isMultiFile) === 1 ? String(dir) : joinRemotePath(String(dir), String(name));
      }
      if (label) item.category = safeDecode(String(label));
      if (message) item.errorMessage = String(message);
      const finishedSec = finishedAt !== undefined ? Number(finishedAt) : 0;
      // Only report elapsed seed time while the torrent is actively seeding (not paused/stopped).
      if (Number(complete) === 1 && Number(active) === 1 && Number(open) === 1 && Number.isFinite(finishedSec) && finishedSec > 0) {
        item.seedingSeconds = Math.max(0, nowSec - finishedSec);
      }
      return item;
    });
    const catLower = category?.toLowerCase();
    return catLower ? items.filter((i) => i.category?.toLowerCase() === catLower) : items;
  }

  async trackers(id: string): Promise<{ url: string; working: boolean; message?: string }[]> {
    const hash = id.toUpperCase();
    const [rows, msg] = await Promise.all([
      this.call('t.multicall', hash, '', 't.url=', 't.is_enabled=', 't.is_usable=', 't.failed_counter=', 't.success_counter=').then((r) => r as XmlRpcValue[][]),
      this.call('d.message', hash).then((m) => String(m).trim() || undefined).catch(() => undefined),
    ]);
    return rows
      .filter(([url, enabled]) => /^https?:|^udp:/i.test(String(url)) && Number(enabled) !== 0)
      .map(([url, , usable, failed, succeeded]) => {
        const failedCount = Number(failed ?? 0);
        const successCount = Number(succeeded ?? 0);
        const working = Number(usable ?? 1) !== 0 && !(failedCount > 0 && successCount === 0);
        return {
          url: String(url),
          working,
          message: !working ? msg : undefined,
        };
      });
  }

  /**
   * rTorrent has no delete-data command: the server deletes the mapped content path itself (removeFromClient).
   * With deleteData, also flag `d.custom5` = "1" so ruTorrent's erasedata plugin or an .rtorrent.rc erase hook
   * removes the files when MUSE can't see them. Without it, clear the flag first (an earlier remove may have set it
   * and then failed at d.erase); if clearing fails, the torrent is not erased.
   */
  async remove(id: string, deleteData: boolean): Promise<void> {
    const hash = id.toUpperCase();
    await this.call('d.custom5.set', hash, deleteData ? '1' : '');
    await this.call('d.erase', hash);
  }

  async setThrottle(limited: boolean, limitKbps = 0, restoreKbps = 0): Promise<number | undefined> {
    // throttle.global_down.max_rate reads bytes/s; 0 means unlimited.
    const before = limited ? await this.call('throttle.global_down.max_rate', '').then(Number).catch(() => undefined) : undefined;
    const kib = limited ? (limitKbps > 0 ? limitKbps : 2000) : Math.max(0, restoreKbps);
    await this.call('throttle.global_down.max_rate.set_kb', '', kib);
    return before !== undefined && Number.isFinite(before) ? Math.max(0, Math.round(before / 1024)) : undefined;
  }
}
