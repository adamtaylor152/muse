// Read-only Docker Engine Auto-Discovery & 1-Click Auto-Configuration Engine.
// Connects to /var/run/docker.sock (or MUSE_DOCKER_HOST / DOCKER_HOST socket proxy) using Node stdlib only,
// discovers sibling media/*arr/downloader containers, extracts config/API keys read-only via Docker's archive API
// (never leaking secrets to the browser), computes exact host-to-container mount mappings, and configures Muse in 1 click.
import { accessSync, constants as fsConstants, existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { hostname as osHostname } from 'node:os';
import { posix } from 'node:path';
import type pg from 'pg';
import { jackettIndexers, prowlarrInspect } from '@muse/acquire';
import { probeLidarr, probeRadarr, probeSonarr } from '@muse/importers';
import { autoMatchCategories, clientCategories, pathMappings, type IntegrationRow, type PathMapping } from './acquire.ts';
import { normalizeClientCategories } from './config.ts';
import { auditDownloadClient } from './integration-health.ts';
import { enqueueImportServices, saveStagedService, type EnqueueServiceInput } from './import-queue.ts';
import { getSetting, logActivity, setSetting } from './jobs.ts';
import { normalizeRootPath } from './paths.ts';
import { normalizeSettingsUrlSecrets, sealFields } from './secrets.ts';
import { probeLocalDirectory } from './storage-audit.ts';
import { randomUUID } from 'node:crypto';

export type DockerAppKind =
  | 'sonarr'
  | 'radarr'
  | 'lidarr'
  | 'seerr'
  | 'tautulli'
  | 'prowlarr'
  | 'jackett'
  | 'plex'
  | 'jellyfin'
  | 'emby'
  | 'subsonic'
  | 'qbittorrent'
  | 'sabnzbd'
  | 'nzbget'
  | 'transmission'
  | 'deluge'
  | 'rtorrent'
  | 'slskd';

export type DockerAppCategory = 'import' | 'indexer' | 'server' | 'client';

export type DockerMount = {
  Type: string;
  Source: string;
  Destination: string;
  RW?: boolean;
};

export type DockerContainerSummary = {
  Id: string;
  Names?: string[];
  Image: string;
  State?: string;
  Status?: string;
  Ports?: { IP?: string; PrivatePort: number; PublicPort?: number; Type?: string }[];
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string; Gateway?: string; NetworkID?: string }>;
  };
};

export type DockerContainerInspect = {
  Id: string;
  Name: string;
  Config?: {
    Hostname?: string;
    Image?: string;
    Env?: string[];
    Labels?: Record<string, string>;
  };
  HostConfig?: {
    NetworkMode?: string;
  };
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string; Gateway?: string; NetworkID?: string }>;
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null>;
  };
  Mounts?: DockerMount[];
};

export type DockerTransport = {
  getJson<T>(path: string): Promise<T>;
  getBuffer(path: string): Promise<Buffer | null>;
};

export type ComputedMountMapping = {
  peerPath: string;
  musePath: string | null;
  hostSource: string;
  mappingNeeded: boolean;
  sameHostVolume: boolean;
};

export type DiscoveredDockerApp = {
  containerId: string;
  containerName: string;
  image: string;
  kind: DockerAppKind;
  category: DockerAppCategory;
  name: string;
  url: string | null;
  networkStatus: 'shared-network' | 'same-host' | 'published-port' | 'separate-network';
  sharedNetworks: string[];
  peerNetworks: string[];
  authStatus: 'key-extracted' | 'no-auth-needed' | 'needs-password' | 'needs-api-key' | 'config-path';
  authHint: string;
  extractedUsername?: string;
  extractedCategory?: string;
  mounts: ComputedMountMapping[];
  missingMounts: { hostSource: string; peerPath: string; recommendedMusePath: string }[];
  alreadyConfigured: boolean;
  readyForAutoConfig: boolean;
};

export type DockerDiscoveryReport = {
  available: boolean;
  socketMounted: boolean;
  viaProxy: boolean;
  reason?: 'not-mounted' | 'permission-denied' | 'unreachable';
  error?: string;
  hint?: string;
  selfContainer: {
    id: string;
    name: string;
    networks: string[];
    mounts: { source: string; destination: string; rw: boolean }[];
  } | null;
  apps: DiscoveredDockerApp[];
  dockerComposeFixes: {
    title: string;
    detail: string;
    composeSnippet: string;
    unraidHint: string;
  }[];
};

type ExtractedSecrets = {
  apiKey?: string;
  username?: string;
  password?: string;
  token?: string;
  port?: number;
  urlBase?: string;
  instanceName?: string;
  downloadDir?: string;
  authBypass?: boolean;
  authRequired?: boolean;
  configPathInMuse?: string;
  hint?: string;
};

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DOCKER_TIMEOUT_MS = 4000;
const DEFAULT_SOCKET = '/var/run/docker.sock';

const CONFIG_DEST_RE = /^(?:\/(?:config|cache|app\/config|var\/run\/docker\.sock|etc|dev|proc|sys|transcode)(?:\/|$)|\/tmp\/?$)/i;

/** Checks whether `/var/run/docker.sock` is mounted or a Docker proxy URL is configured via env. */
export function detectDockerSocketInfo(env: Record<string, string | undefined> = process.env): {
  socketMounted: boolean;
  viaProxy: boolean;
  endpoint: string | null;
  readable: boolean;
} {
  const rawHost = (env.MUSE_DOCKER_HOST || env.DOCKER_HOST || '').trim();
  if (rawHost) {
    if (rawHost.startsWith('unix://')) {
      const sock = rawHost.slice('unix://'.length) || DEFAULT_SOCKET;
      const mounted = existsSync(sock);
      let readable = false;
      if (mounted) {
        try {
          accessSync(sock, fsConstants.R_OK | fsConstants.W_OK);
          readable = true;
        } catch {
          readable = false;
        }
      }
      return { socketMounted: mounted, viaProxy: false, endpoint: rawHost, readable };
    }
    const normalized = rawHost.startsWith('tcp://') ? `http://${rawHost.slice('tcp://'.length)}` : rawHost;
    return { socketMounted: false, viaProxy: true, endpoint: normalized, readable: true };
  }
  const mounted = existsSync(DEFAULT_SOCKET);
  let readable = false;
  if (mounted) {
    try {
      accessSync(DEFAULT_SOCKET, fsConstants.R_OK | fsConstants.W_OK);
      readable = true;
    } catch {
      readable = false;
    }
  }
  return { socketMounted: mounted, viaProxy: false, endpoint: mounted ? `unix://${DEFAULT_SOCKET}` : null, readable };
}

/** Creates a read-only stdlib HTTP transport targeting a Unix socket or HTTP(S) Docker Socket Proxy. */
export function createDockerTransport(endpoint: string): DockerTransport {
  const isUnix = endpoint.startsWith('unix://');
  const socketPath = isUnix ? endpoint.slice('unix://'.length) || DEFAULT_SOCKET : undefined;
  const baseUrl = isUnix ? null : new URL(endpoint.startsWith('tcp://') ? `http://${endpoint.slice('tcp://'.length)}` : endpoint);

  const requestRaw = (path: string): Promise<{ status: number; body: Buffer }> =>
    new Promise((resolve, reject) => {
      const mod = baseUrl?.protocol === 'https:' ? https : http;
      const reqOpts: http.RequestOptions = isUnix
        ? { socketPath, path, method: 'GET', headers: { Host: 'docker' }, timeout: DOCKER_TIMEOUT_MS }
        : {
            hostname: baseUrl!.hostname,
            port: baseUrl!.port || (baseUrl!.protocol === 'https:' ? 443 : 80),
            path: `${baseUrl!.pathname.replace(/\/+$/, '')}${path}`,
            method: 'GET',
            timeout: DOCKER_TIMEOUT_MS,
          };

      const req = mod.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('Docker response exceeded size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      });
      req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
      req.on('error', reject);
      req.end();
    });

  return {
    async getJson<T>(path: string): Promise<T> {
      const { status, body } = await requestRaw(path);
      if (status < 200 || status >= 300) {
        const msg = body.toString('utf8').slice(0, 200);
        throw Object.assign(new Error(`Docker API HTTP ${status}: ${msg}`), { statusCode: status });
      }
      return JSON.parse(body.toString('utf8')) as T;
    },
    async getBuffer(path: string): Promise<Buffer | null> {
      const { status, body } = await requestRaw(path);
      if (status === 404 || status === 403 || status === 400) return null;
      if (status < 200 || status >= 300) return null;
      return body;
    },
  };
}

/** Extracts the first regular file's bytes from a POSIX / ustar tar buffer (returned by Docker's `/archive` API). */
export function extractSingleTarFile(tar: Buffer): Buffer | null {
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // All-zero block signals end of archive.
    if (header.every((b) => b === 0)) return null;

    const typeFlag = header[156]!;
    const sizeField = header.subarray(124, 136);
    let size = 0;
    if ((sizeField[0]! & 0x80) !== 0) {
      // GNU base-256 big-endian binary size
      for (let i = 1; i < sizeField.length; i++) size = size * 256 + sizeField[i]!;
    } else {
      const oct = sizeField.toString('ascii').replace(/\0.*$/, '').trim();
      size = oct ? Number.parseInt(oct, 8) : 0;
    }
    if (!Number.isFinite(size) || size < 0) return null;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) return null;

    // Regular file ('0' = 48 or NUL = 0)
    if (typeFlag === 48 || typeFlag === 0) {
      return tar.subarray(dataStart, dataEnd);
    }
    // Advance past header + padded 512-byte data blocks (e.g. PAX extended header 'x' or directory '5').
    const padded = Math.ceil(size / 512) * 512;
    offset = dataStart + padded;
  }
  return null;
}

// ---------- Pure Config Parsers ----------

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function parseArrConfigXml(xml: string): { apiKey?: string; port?: number; urlBase?: string; instanceName?: string } {
  const tag = (name: string) => {
    const m = xml.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, 'i'));
    return m?.[1]?.trim() ? decodeXmlEntities(m[1].trim()) : undefined;
  };
  const portRaw = tag('Port');
  const port = portRaw && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined;
  const rawBase = tag('UrlBase');
  const urlBase = rawBase ? `/${rawBase.replace(/^\/+|\/+$/g, '')}` : undefined;
  return {
    apiKey: tag('ApiKey'),
    port,
    urlBase: urlBase === '/' ? undefined : urlBase,
    instanceName: tag('InstanceName'),
  };
}

export function parseJackettConfigJson(raw: string): { apiKey?: string; port?: number; urlBase?: string } {
  try {
    const j = JSON.parse(raw) as { APIKey?: string; Port?: number; BasePathOverride?: string };
    const base = typeof j.BasePathOverride === 'string' && j.BasePathOverride.trim()
      ? `/${j.BasePathOverride.trim().replace(/^\/+|\/+$/g, '')}`
      : undefined;
    return {
      apiKey: typeof j.APIKey === 'string' && j.APIKey.trim() ? j.APIKey.trim() : undefined,
      port: typeof j.Port === 'number' ? j.Port : undefined,
      urlBase: base === '/' ? undefined : base,
    };
  } catch {
    return {};
  }
}

export function parseSabnzbdIni(ini: string): { apiKey?: string; port?: number; urlBase?: string; completeDir?: string } {
  const val = (key: string) => {
    const m = ini.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, 'im'));
    return m?.[1]?.trim() || undefined;
  };
  const portRaw = val('port');
  const port = portRaw && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined;
  const rawBase = val('url_base');
  const cleanBase = rawBase && rawBase !== '/sabnzbd' ? `/${rawBase.replace(/^\/+|\/+$/g, '')}` : undefined;
  return {
    apiKey: val('api_key'),
    port,
    urlBase: cleanBase === '/' ? undefined : cleanBase,
    completeDir: val('complete_dir'),
  };
}

export function parseNzbgetConf(conf: string): { username?: string; password?: string; port?: number; destDir?: string } {
  const val = (key: string) => {
    const m = conf.match(new RegExp(`^\\s*${key}\\s*=\\s*(.*?)\\s*$`, 'im'));
    return m?.[1]?.trim() || undefined;
  };
  const portRaw = val('ControlPort');
  return {
    username: val('ControlUsername'),
    password: val('ControlPassword'),
    port: portRaw && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined,
    destDir: val('DestDir'),
  };
}

export function parseQbittorrentConf(conf: string): {
  username?: string;
  port?: number;
  localHostAuth?: boolean;
  whitelistEnabled?: boolean;
  savePath?: string;
} {
  const val = (key: string) => {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = conf.match(new RegExp(`^\\s*${escaped}\\s*=\\s*(.*?)\\s*$`, 'im'));
    return m?.[1]?.trim() || undefined;
  };
  const portRaw = val('WebUI\\Port');
  const localAuth = val('WebUI\\LocalHostAuth');
  const wl = val('WebUI\\AuthSubnetWhitelistEnabled');
  return {
    username: val('WebUI\\Username') ?? 'admin',
    port: portRaw && /^\d+$/.test(portRaw) ? Number(portRaw) : undefined,
    localHostAuth: localAuth === undefined ? true : localAuth.toLowerCase() !== 'false',
    whitelistEnabled: wl?.toLowerCase() === 'true',
    savePath: val('Session\\DefaultSavePath') ?? val('Downloads\\SavePath'),
  };
}

export function parseTransmissionSettings(raw: string): {
  authRequired?: boolean;
  username?: string;
  port?: number;
  downloadDir?: string;
} {
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    return {
      authRequired: Boolean(j['rpc-authentication-required']),
      username: typeof j['rpc-username'] === 'string' && j['rpc-username'] ? j['rpc-username'] : undefined,
      port: typeof j['rpc-port'] === 'number' ? j['rpc-port'] : undefined,
      downloadDir: typeof j['download-dir'] === 'string' ? j['download-dir'] : undefined,
    };
  } catch {
    return {};
  }
}

export function parsePlexPreferencesXml(xml: string): { friendlyName?: string; machineId?: string; token?: string } {
  const attr = (name: string) => {
    const m = xml.match(new RegExp(`\\b${name}="([^"]+)"`));
    return m?.[1]?.trim() ? decodeXmlEntities(m[1].trim()) : undefined;
  };
  return {
    friendlyName: attr('FriendlyName'),
    machineId: attr('ProcessedMachineIdentifier') ?? attr('MachineIdentifier'),
    token: attr('PlexOnlineToken'),
  };
}

// ---------- App Classification & Default Ports ----------

const APP_SPECS: {
  kind: DockerAppKind;
  category: DockerAppCategory;
  name: string;
  defaultPort: number;
  match: RegExp;
}[] = [
  { kind: 'sonarr', category: 'import', name: 'Sonarr', defaultPort: 8989, match: /(?:^|[\/_-])sonarr(?:$|[\/_:-])/i },
  { kind: 'radarr', category: 'import', name: 'Radarr', defaultPort: 7878, match: /(?:^|[\/_-])radarr(?:$|[\/_:-])/i },
  { kind: 'lidarr', category: 'import', name: 'Lidarr', defaultPort: 8686, match: /(?:^|[\/_-])lidarr(?:$|[\/_:-])/i },
  { kind: 'seerr', category: 'import', name: 'Seerr / Overseerr', defaultPort: 5055, match: /(?:^|[\/_-])(?:overseerr|jellyseerr|seerr)(?:$|[\/_:-])/i },
  { kind: 'tautulli', category: 'import', name: 'Tautulli', defaultPort: 8181, match: /(?:^|[\/_-])tautulli(?:$|[\/_:-])/i },
  { kind: 'prowlarr', category: 'indexer', name: 'Prowlarr', defaultPort: 9696, match: /(?:^|[\/_-])prowlarr(?:$|[\/_:-])/i },
  { kind: 'jackett', category: 'indexer', name: 'Jackett', defaultPort: 9117, match: /(?:^|[\/_-])jackett(?:$|[\/_:-])/i },
  { kind: 'plex', category: 'server', name: 'Plex Media Server', defaultPort: 32400, match: /(?:^|[\/_-])(?:plex(?:pass|ms)?|pms-docker|plex-media-server)(?:$|[\/_:-])/i },
  { kind: 'jellyfin', category: 'server', name: 'Jellyfin', defaultPort: 8096, match: /(?:^|[\/_-])jellyfin(?:$|[\/_:-])/i },
  { kind: 'emby', category: 'server', name: 'Emby', defaultPort: 8096, match: /(?:^|[\/_-])emby(?:server)?(?:$|[\/_:-])/i },
  { kind: 'subsonic', category: 'server', name: 'Navidrome', defaultPort: 4533, match: /(?:^|[\/_-])navidrome(?:$|[\/_:-])/i },
  { kind: 'qbittorrent', category: 'client', name: 'qBittorrent', defaultPort: 8080, match: /(?:^|[\/_-])(?:qbittorrent(?:[-_]?(?:vpn|nox))?|qbit)(?:$|[\/_:-])/i },
  { kind: 'sabnzbd', category: 'client', name: 'SABnzbd', defaultPort: 8080, match: /(?:^|[\/_-])sabnzbd(?:[-_]?vpn)?(?:$|[\/_:-])/i },
  { kind: 'nzbget', category: 'client', name: 'NZBGet', defaultPort: 6789, match: /(?:^|[\/_-])nzbget(?:$|[\/_:-])/i },
  { kind: 'transmission', category: 'client', name: 'Transmission', defaultPort: 9091, match: /(?:^|[\/_-])transmission(?:[-_]?(?:open)?vpn)?(?:$|[\/_:-])/i },
  { kind: 'deluge', category: 'client', name: 'Deluge', defaultPort: 8112, match: /(?:^|[\/_-])deluge(?:[-_]?vpn)?(?:$|[\/_:-])/i },
  { kind: 'rtorrent', category: 'client', name: 'rTorrent', defaultPort: 8000, match: /(?:^|[\/_-])(?:rtorrent|rutorrent)(?:[-_]?vpn)?(?:$|[\/_:-])/i },
  { kind: 'slskd', category: 'client', name: 'Soulseek (slskd)', defaultPort: 5030, match: /(?:^|[\/_-])slskd(?:$|[\/_:-])/i },
];

export function classifyDockerContainer(image: string, containerName: string): (typeof APP_SPECS)[number] | null {
  // Never match postgres/redis/gluetun/wireguard/proxy sidecars or Muse itself.
  const imgNoTag = image.split('@')[0]!.split(':')[0]!;
  if (/(?:^|[\/_-])(muse|muse360|postgres|postgresql|redis|mariadb|mysql|flaresolverr|gluetun|wireguard|nordlynx|socket-proxy)(?:$|[\/_-])/i.test(imgNoTag)) {
    return null;
  }
  for (const spec of APP_SPECS) {
    if (spec.match.test(imgNoTag) || spec.match.test(containerName)) return spec;
  }
  return null;
}

function parseEnvMap(envList?: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const item of envList ?? []) {
    const idx = item.indexOf('=');
    if (idx > 0) m.set(item.slice(0, idx), item.slice(idx + 1));
  }
  return m;
}

function normHostPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

/** Mathematically computes exact path mappings between Muse's container mounts and a sibling container's mounts by comparing host Source paths. */
export function computeMountMappings(
  selfMounts: DockerMount[],
  peerMounts: DockerMount[],
): {
  mounts: ComputedMountMapping[];
  missingMounts: { hostSource: string; peerPath: string; recommendedMusePath: string }[];
} {
  const selfBinds = selfMounts
    .filter((m) => m.Type === 'bind' && m.Source && m.Destination && !CONFIG_DEST_RE.test(m.Destination))
    .map((m) => ({ source: normHostPath(m.Source), dest: normHostPath(m.Destination) }));

  const peerBinds = peerMounts
    .filter((m) => m.Type === 'bind' && m.Source && m.Destination && !CONFIG_DEST_RE.test(m.Destination))
    .map((m) => ({ source: normHostPath(m.Source), dest: normHostPath(m.Destination) }));

  const mounts: ComputedMountMapping[] = [];
  const missingMounts: { hostSource: string; peerPath: string; recommendedMusePath: string }[] = [];

  for (const pm of peerBinds) {
    // 1. Peer host path is equal to or inside one of Muse's bind mounts.
    const enclosing = selfBinds
      .filter((sm) => pm.source === sm.source || pm.source.startsWith(sm.source === '/' ? '/' : `${sm.source}/`))
      .sort((a, b) => b.source.length - a.source.length)[0];

    if (enclosing) {
      const rel = pm.source === enclosing.source ? '' : pm.source.slice(enclosing.source.length).replace(/^\/+/, '');
      const musePath = rel ? posix.join(enclosing.dest, rel) : enclosing.dest;
      mounts.push({
        peerPath: pm.dest,
        musePath,
        hostSource: pm.source,
        mappingNeeded: pm.dest !== musePath,
        sameHostVolume: true,
      });
      continue;
    }

    // 2. One of Muse's bind mounts is inside the peer's host path (e.g. peer has /mnt/data:/data, Muse has /mnt/data/downloads:/downloads).
    const nested = selfBinds
      .filter((sm) => sm.source.startsWith(pm.source === '/' ? '/' : `${pm.source}/`))
      .sort((a, b) => a.source.length - b.source.length)[0];

    if (nested) {
      const rel = nested.source.slice(pm.source.length).replace(/^\/+/, '');
      const peerSub = rel ? posix.join(pm.dest, rel) : pm.dest;
      mounts.push({
        peerPath: peerSub,
        musePath: nested.dest,
        hostSource: nested.source,
        mappingNeeded: peerSub !== nested.dest,
        sameHostVolume: true,
      });
      continue;
    }

    // 3. No overlap at all — this host path is NOT mounted in Muse!
    mounts.push({
      peerPath: pm.dest,
      musePath: null,
      hostSource: pm.source,
      mappingNeeded: true,
      sameHostVolume: false,
    });
    missingMounts.push({
      hostSource: pm.source,
      peerPath: pm.dest,
      recommendedMusePath: pm.dest,
    });
  }

  return { mounts, missingMounts };
}

function findConfigPathInMuse(selfMounts: DockerMount[], peerMounts: DockerMount[], peerConfigDest: string): string | null {
  const peerCfg = peerMounts.find((m) => m.Type === 'bind' && normHostPath(m.Destination) === normHostPath(peerConfigDest));
  if (!peerCfg?.Source) return null;
  const pSrc = normHostPath(peerCfg.Source);
  for (const sm of selfMounts) {
    if (sm.Type !== 'bind' || !sm.Source || !sm.Destination) continue;
    const sSrc = normHostPath(sm.Source);
    if (pSrc === sSrc || pSrc.startsWith(sSrc === '/' ? '/' : `${sSrc}/`)) {
      const rel = pSrc === sSrc ? '' : pSrc.slice(sSrc.length).replace(/^\/+/, '');
      return rel ? posix.join(normHostPath(sm.Destination), rel) : normHostPath(sm.Destination);
    }
  }
  return null;
}

async function readContainerFile(transport: DockerTransport, containerId: string, filePath: string): Promise<string | null> {
  const tar = await transport.getBuffer(`/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(filePath)}`);
  if (!tar) return null;
  const fileBuf = extractSingleTarFile(tar);
  return fileBuf ? fileBuf.toString('utf8') : null;
}

async function extractAppConfig(
  transport: DockerTransport,
  spec: (typeof APP_SPECS)[number],
  insp: DockerContainerInspect,
  selfMounts: DockerMount[],
): Promise<ExtractedSecrets> {
  const env = parseEnvMap(insp.Config?.Env);
  const id = insp.Id;

  if (spec.kind === 'sonarr' || spec.kind === 'radarr' || spec.kind === 'lidarr' || spec.kind === 'prowlarr') {
    const xml = await readContainerFile(transport, id, '/config/config.xml');
    if (xml) {
      const parsed = parseArrConfigXml(xml);
      return {
        ...parsed,
        hint: parsed.apiKey ? 'API key read from /config/config.xml' : 'Found /config/config.xml (API key not set yet)',
      };
    }
    return { hint: 'Could not read /config/config.xml (enter API key manually)' };
  }

  if (spec.kind === 'jackett') {
    const raw =
      (await readContainerFile(transport, id, '/config/Jackett/ServerConfig.json'))
      ?? (await readContainerFile(transport, id, '/config/ServerConfig.json'));
    if (raw) {
      const parsed = parseJackettConfigJson(raw);
      return { ...parsed, hint: parsed.apiKey ? 'API key read from ServerConfig.json' : 'Enter Jackett API key' };
    }
    return { hint: 'Enter Jackett API key' };
  }

  if (spec.kind === 'sabnzbd') {
    const ini =
      (await readContainerFile(transport, id, '/config/sabnzbd.ini'))
      ?? (await readContainerFile(transport, id, '/config/config/sabnzbd.ini'));
    if (ini) {
      const parsed = parseSabnzbdIni(ini);
      return {
        apiKey: parsed.apiKey,
        port: parsed.port,
        urlBase: parsed.urlBase,
        downloadDir: parsed.completeDir,
        hint: parsed.apiKey ? 'API key read from sabnzbd.ini' : 'Enter SABnzbd API key',
      };
    }
    return { hint: 'Enter SABnzbd API key' };
  }

  if (spec.kind === 'nzbget') {
    const conf =
      (await readContainerFile(transport, id, '/config/nzbget.conf'))
      ?? (await readContainerFile(transport, id, '/config/config/nzbget.conf'));
    if (conf) {
      const parsed = parseNzbgetConf(conf);
      return {
        username: parsed.username,
        password: parsed.password,
        port: parsed.port,
        downloadDir: parsed.destDir,
        hint: parsed.password ? 'Credentials read from nzbget.conf' : 'Enter NZBGet ControlPassword',
      };
    }
    return { hint: 'Enter NZBGet credentials' };
  }

  if (spec.kind === 'qbittorrent') {
    const rawPorts = env.get('WEBUI_PORT') ?? env.get('QBT_WEBUI_PORT') ?? env.get('WEBUI_PORTS')?.split(',')[0]?.split('/')[0];
    const envPort = rawPorts && /^\d+$/.test(rawPorts.trim()) ? Number(rawPorts.trim()) : undefined;
    const conf =
      (await readContainerFile(transport, id, '/config/qBittorrent/qBittorrent.conf'))
      ?? (await readContainerFile(transport, id, '/config/qBittorrent/config/qBittorrent.conf'))
      ?? (await readContainerFile(transport, id, '/config/config/qBittorrent.conf'));
    if (conf) {
      const parsed = parseQbittorrentConf(conf);
      const bypass = parsed.localHostAuth === false || parsed.whitelistEnabled === true;
      return {
        username: parsed.username,
        port: envPort ?? parsed.port,
        downloadDir: parsed.savePath,
        authBypass: bypass,
        authRequired: !bypass,
        hint: bypass
          ? 'Auth whitelist/bypass detected in qBittorrent.conf'
          : `Username “${parsed.username ?? 'admin'}” detected — enter password to connect`,
      };
    }
    return { port: envPort, username: 'admin', authRequired: true, hint: 'Enter qBittorrent WebUI username & password' };
  }

  if (spec.kind === 'transmission') {
    const envUser = env.get('USER') ?? env.get('TRANSMISSION_RPC_USERNAME');
    const envPass = env.get('PASS') ?? env.get('TRANSMISSION_RPC_PASSWORD');
    const raw =
      (await readContainerFile(transport, id, '/config/settings.json'))
      ?? (await readContainerFile(transport, id, '/data/transmission-home/settings.json'));
    if (raw) {
      const parsed = parseTransmissionSettings(raw);
      return {
        username: parsed.username ?? envUser,
        password: envPass,
        port: parsed.port,
        downloadDir: parsed.downloadDir,
        authRequired: parsed.authRequired,
        authBypass: parsed.authRequired === false,
        hint: parsed.authRequired === false
          ? 'RPC auth disabled — ready to connect'
          : envPass
            ? 'Credentials found in container env'
            : 'Enter Transmission RPC password',
      };
    }
    return {
      username: envUser,
      password: envPass,
      authRequired: !envPass,
      hint: envPass ? 'Credentials found in container env' : 'Enter Transmission credentials',
    };
  }

  if (spec.kind === 'slskd') {
    const key = env.get('SLSKD_API_KEY') ?? env.get('SLSKD_WEB_AUTHENTICATION_API_KEYS');
    return {
      apiKey: key,
      hint: key ? 'API key found in container env' : 'Enter slskd API key',
    };
  }

  if (spec.kind === 'plex') {
    // Support LinuxServer/official, Binhex (/config/Plex Media Server/...), and Hotio (/config/Preferences.xml).
    const xml =
      (await readContainerFile(transport, id, '/config/Library/Application Support/Plex Media Server/Preferences.xml'))
      ?? (await readContainerFile(transport, id, '/config/Plex Media Server/Preferences.xml'))
      ?? (await readContainerFile(transport, id, '/config/Preferences.xml'));
    if (xml) {
      const parsed = parsePlexPreferencesXml(xml);
      return {
        instanceName: parsed.friendlyName,
        token: parsed.token,
        hint: parsed.token ? 'Plex server & token read from Preferences.xml' : 'Connect via Sign in with Plex',
      };
    }
    return { hint: 'Connect via Sign in with Plex' };
  }

  if (spec.kind === 'seerr') {
    const mapped =
      findConfigPathInMuse(selfMounts, insp.Mounts ?? [], '/app/config')
      ?? findConfigPathInMuse(selfMounts, insp.Mounts ?? [], '/config');
    return {
      configPathInMuse: mapped ?? undefined,
      hint: mapped ? `Config folder reachable at ${mapped}` : 'Mount Seerr’s /app/config into Muse to import requests',
    };
  }

  if (spec.kind === 'tautulli') {
    const mapped = findConfigPathInMuse(selfMounts, insp.Mounts ?? [], '/config');
    return {
      configPathInMuse: mapped ? posix.join(mapped, 'tautulli.db') : undefined,
      hint: mapped ? `tautulli.db reachable at ${posix.join(mapped, 'tautulli.db')}` : 'Upload tautulli.db or mount Tautulli’s /config',
    };
  }

  return { hint: `Detected ${spec.name} container` };
}

const MACVLAN_NET_RE = /^(?:br|bond|eth|vhost)\d+(?:\.\d+)?$/i;
const UNRAID_STORAGE_PREFIX_RE = /^\/mnt\/(user|user0|cache|disk\d+|remotes)\/([^/]+)(?:\/(.*))?$/i;

function unraidShareInfo(hostPath: string): { root: string; share: string; tail: string } | null {
  const m = normHostPath(hostPath).match(UNRAID_STORAGE_PREFIX_RE);
  if (!m) return null;
  return { root: `/mnt/${m[1]!.toLowerCase()}`, share: m[2]!, tail: m[3] ?? '' };
}

export function resolvePeerUrl(
  selfInsp: DockerContainerInspect | null,
  peerInsp: DockerContainerInspect,
  port: number,
  urlBase?: string,
  networkHolderInsp?: DockerContainerInspect | null,
): { url: string | null; networkStatus: DiscoveredDockerApp['networkStatus']; sharedNetworks: string[]; peerNetworks: string[] } {
  // For VPN sidecars (`--net=container:gluetun` / `container:<id>`), inspect the parent container's network stack.
  const netInsp = networkHolderInsp ?? peerInsp;
  const peerName = netInsp.Name.replace(/^\/+/, '');
  const selfNets = selfInsp?.NetworkSettings?.Networks ?? {};
  const peerNets = netInsp.NetworkSettings?.Networks ?? {};
  const selfNetNames = Object.keys(selfNets);
  const peerNetNames = Object.keys(peerNets);
  const sharedNetworks = selfNetNames.filter((n) => n in peerNets);
  const suffix = urlBase ? `/${urlBase.replace(/^\/+|\/+$/g, '')}` : '';

  const selfHostMode = selfInsp?.HostConfig?.NetworkMode === 'host' || selfNetNames.includes('host');
  const peerHostMode = netInsp.HostConfig?.NetworkMode === 'host' || peerNetNames.includes('host');

  if (selfHostMode && peerHostMode) {
    return { url: `http://127.0.0.1:${port}${suffix}`, networkStatus: 'same-host', sharedNetworks: ['host'], peerNetworks: peerNetNames };
  }

  // Prefer user-defined shared bridge network (Docker embedded DNS resolves container name reliably).
  // Note: Unraid macvlan/ipvlan networks (br0, bond0, eth0, vhost0) do NOT provide container-name DNS — use static IP!
  const customBridgeShared = sharedNetworks.find((n) => n !== 'bridge' && n !== 'host' && n !== 'none' && !MACVLAN_NET_RE.test(n));
  if (customBridgeShared) {
    return { url: `http://${peerName}:${port}${suffix}`, networkStatus: 'shared-network', sharedNetworks, peerNetworks: peerNetNames };
  }

  const macvlanShared = sharedNetworks.find((n) => MACVLAN_NET_RE.test(n));
  if (macvlanShared) {
    const ip = peerNets[macvlanShared]?.IPAddress;
    if (ip) {
      return { url: `http://${ip}:${port}${suffix}`, networkStatus: 'shared-network', sharedNetworks, peerNetworks: peerNetNames };
    }
  }

  // Both on default `bridge`: Docker default bridge has no container-name DNS, so use container IP!
  if (sharedNetworks.includes('bridge')) {
    const ip = peerNets.bridge?.IPAddress;
    if (ip) {
      return { url: `http://${ip}:${port}${suffix}`, networkStatus: 'shared-network', sharedNetworks, peerNetworks: peerNetNames };
    }
  }

  // Check if peer exposes a host-published port and use gateway IP (reachable from bridge containers on Linux/Unraid/Docker Desktop).
  const portBinding = netInsp.NetworkSettings?.Ports?.[`${port}/tcp`]?.[0];
  const hostPort = portBinding?.HostPort ? Number(portBinding.HostPort) : undefined;
  const selfGateway = Object.values(selfNets).map((n) => n.Gateway).find(Boolean);
  if (hostPort && selfGateway) {
    return { url: `http://${selfGateway}:${hostPort}${suffix}`, networkStatus: 'published-port', sharedNetworks, peerNetworks: peerNetNames };
  }
  if (peerHostMode && selfGateway) {
    return { url: `http://${selfGateway}:${port}${suffix}`, networkStatus: 'same-host', sharedNetworks, peerNetworks: peerNetNames };
  }

  // Unraid custom br0/ipvlan static LAN IP: reachable when "Host access to custom networks" is enabled or from host mode.
  const peerMacvlanNet = peerNetNames.find((n) => MACVLAN_NET_RE.test(n) && peerNets[n]?.IPAddress);
  if (peerMacvlanNet && peerNets[peerMacvlanNet]?.IPAddress) {
    return {
      url: `http://${peerNets[peerMacvlanNet]!.IPAddress}:${port}${suffix}`,
      networkStatus: selfHostMode ? 'published-port' : 'separate-network',
      sharedNetworks,
      peerNetworks: peerNetNames,
    };
  }

  return {
    url: hostPort ? `http://host.docker.internal:${hostPort}${suffix}` : null,
    networkStatus: 'separate-network',
    sharedNetworks,
    peerNetworks: peerNetNames,
  };
}

function findSelfContainer(list: DockerContainerSummary[], selfHostname: string): DockerContainerSummary | undefined {
  // 1. Exact container ID prefix match (Docker sets container hostname to first 12 chars of container ID).
  const byId = list.find((c) => selfHostname && (c.Id.startsWith(selfHostname) || c.Id.slice(0, 12) === selfHostname));
  if (byId) return byId;
  // 2. Fallback: image or container name contains `muse` (excluding postgres db).
  return list.find((c) => {
    const img = c.Image.toLowerCase();
    const names = (c.Names ?? []).join(' ').toLowerCase();
    return (img.includes('/muse') || img.startsWith('muse:') || /\bmuse(?:360)?\b/.test(names)) && !img.includes('postgres');
  });
}

export function commonHostParent(paths: string[]): string | null {
  const clean = paths.map(normHostPath).filter((p) => p && p !== '/');
  if (!clean.length) return null;
  const split = clean.map((p) => p.split('/').filter(Boolean));
  const first = split[0]!;
  const common: string[] = [];
  for (let i = 0; i < first.length; i++) {
    if (split.every((s) => s[i] === first[i])) common.push(first[i]!);
    else break;
  }
  if (common.length < 2) return null;
  const candidate = `/${common.join('/')}`;
  // Never recommend mounting all of Unraid's /mnt/user, /mnt/cache, /mnt/user0, /mnt/disk*, /mnt/remotes
  // or Synology's /volume1 root (which exposes appdata, system, domains, etc.).
  if (/^\/mnt\/(?:user|user0|cache|disk\d+|remotes)$/i.test(candidate)) return null;
  if (/^\/volume\d+$/i.test(candidate)) return null;
  return candidate;
}

/** Discovers sibling media, *arr, indexer, and downloader containers via Docker Engine API (read-only). */
export async function discoverDockerStack(
  db: pg.Pool,
  opts: { transport?: DockerTransport; env?: Record<string, string | undefined>; selfHostname?: string } = {},
): Promise<DockerDiscoveryReport> {
  const sockInfo = detectDockerSocketInfo(opts.env);
  if (!opts.transport && !sockInfo.endpoint) {
    return {
      available: false,
      socketMounted: false,
      viaProxy: false,
      reason: 'not-mounted',
      hint: 'Mount /var/run/docker.sock:/var/run/docker.sock:ro (or set MUSE_DOCKER_HOST to a docker-socket-proxy) during setup for 1-click auto-discovery.',
      selfContainer: null,
      apps: [],
      dockerComposeFixes: [],
    };
  }
  if (!opts.transport && sockInfo.socketMounted && !sockInfo.readable) {
    return {
      available: false,
      socketMounted: true,
      viaProxy: false,
      reason: 'permission-denied',
      error: 'Muse 360 sees /var/run/docker.sock, but does not have permission to read it.',
      hint: 'Add your host docker group GID (e.g. group_add: ["999"] in compose.yaml) or point MUSE_DOCKER_HOST at tecnativa/docker-socket-proxy with CONTAINERS=1.',
      selfContainer: null,
      apps: [],
      dockerComposeFixes: [],
    };
  }

  const transport = opts.transport ?? createDockerTransport(sockInfo.endpoint!);
  let containers: DockerContainerSummary[];
  try {
    containers = await transport.getJson<DockerContainerSummary[]>('/containers/json');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const isPerm = code === 'EACCES' || code === 'EPERM';
    return {
      available: false,
      socketMounted: sockInfo.socketMounted,
      viaProxy: sockInfo.viaProxy,
      reason: isPerm ? 'permission-denied' : 'unreachable',
      error: err instanceof Error ? err.message : String(err),
      hint: isPerm
        ? 'Add your host docker group GID (group_add in compose.yaml) or use tecnativa/docker-socket-proxy.'
        : 'Could not reach the Docker Engine API.',
      selfContainer: null,
      apps: [],
      dockerComposeFixes: [],
    };
  }

  const selfSummary = findSelfContainer(containers, opts.selfHostname ?? osHostname());
  const selfInsp = selfSummary
    ? await transport.getJson<DockerContainerInspect>(`/containers/${encodeURIComponent(selfSummary.Id)}/json`).catch(() => null)
    : null;
  const selfMounts = selfInsp?.Mounts ?? [];

  // Load already-configured apps so we badge them clearly.
  const [existingServers, existingClients, existingIndexers, existingQueue] = await Promise.all([
    db.query<{ kind: string; name: string }>(`select kind, name from media_server`),
    db.query<{ implementation: string; name: string; enabled: boolean }>(`select implementation, name, enabled from download_client`),
    db.query<{ implementation: string; name: string }>(`select implementation, name from indexer`),
    db.query<{ app: string; status: string }>(`select app, status from import_queue where status <> 'cancelled'`),
  ]);

  const apps: DiscoveredDockerApp[] = [];
  const allMissingMounts: { appName: string; hostSource: string; peerPath: string; recommendedMusePath: string }[] = [];
  const unraidMixedRoots: { appName: string; share: string; peerSource: string; museSource: string }[] = [];
  const networkHolderCache = new Map<string, DockerContainerInspect | null>();

  const resolveNetworkHolder = async (insp: DockerContainerInspect): Promise<DockerContainerInspect | null> => {
    const mode = insp.HostConfig?.NetworkMode ?? '';
    if (!mode.startsWith('container:')) return null;
    const ref = mode.slice('container:'.length).trim();
    if (!ref) return null;
    if (networkHolderCache.has(ref)) return networkHolderCache.get(ref) ?? null;
    const match = containers.find(
      (x) =>
        x.Id === ref
        || x.Id.startsWith(ref)
        || (x.Names ?? []).some((n) => n.replace(/^\/+/, '') === ref),
    );
    const holderId = match?.Id ?? ref;
    const holder = await transport.getJson<DockerContainerInspect>(`/containers/${encodeURIComponent(holderId)}/json`).catch(() => null);
    networkHolderCache.set(ref, holder);
    return holder;
  };

  const selfMediaBinds = selfMounts
    .filter((m) => m.Type === 'bind' && m.Source && m.Destination && !CONFIG_DEST_RE.test(m.Destination))
    .map((m) => ({ source: normHostPath(m.Source), dest: normHostPath(m.Destination), unraid: unraidShareInfo(m.Source) }));

  for (const c of containers) {
    if (selfSummary && c.Id === selfSummary.Id) continue;
    const cName = (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\/+/, '');
    const spec = classifyDockerContainer(c.Image, cName);
    if (!spec) continue;

    const insp = await transport.getJson<DockerContainerInspect>(`/containers/${encodeURIComponent(c.Id)}/json`).catch(() => null);
    if (!insp) continue;

    const networkHolder = await resolveNetworkHolder(insp);
    const extracted = await extractAppConfig(transport, spec, insp, selfMounts);
    const port = extracted.port ?? spec.defaultPort;
    const { url, networkStatus, sharedNetworks, peerNetworks } = resolvePeerUrl(selfInsp, insp, port, extracted.urlBase, networkHolder);
    const { mounts, missingMounts } = computeMountMappings(selfMounts, insp.Mounts ?? []);

    // Detect Unraid FUSE (/mnt/user/<share>) vs direct pool/disk (/mnt/cache/<share>, /mnt/user0/<share>, /mnt/diskN/<share>) mismatches.
    for (const mm of missingMounts) {
      allMissingMounts.push({ appName: extracted.instanceName || spec.name, ...mm });
      const peerUnraid = unraidShareInfo(mm.hostSource);
      if (peerUnraid) {
        const sameShareSelf = selfMediaBinds.find(
          (sb) => sb.unraid && sb.unraid.share.toLowerCase() === peerUnraid.share.toLowerCase() && sb.unraid.root !== peerUnraid.root,
        );
        if (sameShareSelf) {
          unraidMixedRoots.push({
            appName: extracted.instanceName || spec.name,
            share: peerUnraid.share,
            peerSource: mm.hostSource,
            museSource: sameShareSelf.source,
          });
        }
      }
    }

    let authStatus: DiscoveredDockerApp['authStatus'] = 'needs-api-key';
    if (spec.kind === 'seerr' || spec.kind === 'tautulli') {
      authStatus = extracted.configPathInMuse ? 'config-path' : 'needs-api-key';
    } else if (extracted.apiKey || extracted.token || (extracted.username && extracted.password)) {
      authStatus = 'key-extracted';
    } else if (extracted.authBypass) {
      authStatus = 'no-auth-needed';
    } else if (spec.kind === 'qbittorrent' || spec.kind === 'transmission' || spec.kind === 'deluge' || spec.kind === 'rtorrent' || spec.kind === 'subsonic' || spec.kind === 'nzbget') {
      authStatus = 'needs-password';
    } else {
      authStatus = 'needs-api-key';
    }

    const alreadyConfigured =
      spec.category === 'server'
        ? existingServers.rows.some((s) => s.kind === spec.kind)
        : spec.category === 'client'
          ? existingClients.rows.some((cl) => cl.implementation.toLowerCase() === spec.kind && cl.enabled)
          : spec.category === 'indexer'
            ? existingIndexers.rows.length > 0
            : existingQueue.rows.some((q) => q.app === spec.kind);

    const readyForAutoConfig = Boolean(
      (authStatus === 'key-extracted' || authStatus === 'no-auth-needed' || authStatus === 'config-path')
      && (url || authStatus === 'config-path'),
    );

    apps.push({
      containerId: insp.Id,
      containerName: cName,
      image: c.Image,
      kind: spec.kind,
      category: spec.category,
      name: extracted.instanceName || spec.name,
      url,
      networkStatus,
      sharedNetworks,
      peerNetworks,
      authStatus,
      authHint: extracted.hint ?? `Detected ${spec.name}`,
      ...(extracted.username ? { extractedUsername: extracted.username } : {}),
      mounts,
      missingMounts,
      alreadyConfigured,
      readyForAutoConfig,
    });
  }

  // Generate exact-host-path Docker Compose / Unraid volume fixes if any sibling app uses unmounted host paths.
  const dockerComposeFixes: DockerDiscoveryReport['dockerComposeFixes'] = [];
  if (allMissingMounts.length > 0) {
    const uniqueHostSources = [...new Set(allMissingMounts.map((m) => m.hostSource))];
    const selfHostSources = selfMounts
      .filter((m) => m.Type === 'bind' && m.Source && !CONFIG_DEST_RE.test(m.Destination))
      .map((m) => m.Source);
    const sharedParent = commonHostParent([...uniqueHostSources, ...selfHostSources]);

    if (sharedParent) {
      const targetDest = sharedParent.endsWith('/data') ? '/data' : '/media';
      dockerComposeFixes.push({
        title: `Unify mounts under your real host folder ${sharedParent}`,
        detail: `Your containers mount ${uniqueHostSources.join(', ')}, which aren’t visible inside Muse 360 yet. Mounting their shared host parent ${sharedParent} into Muse 360 gives instant visibility and same-filesystem hardlinks.`,
        composeSnippet: `services:\n  muse:\n    volumes:\n      - ${sharedParent}:${targetDest}`,
        unraidHint: `On Unraid, set Muse360’s Host Path to ${sharedParent} → Container Path ${targetDest} (matching your other containers).`,
      });
    } else {
      const lines = allMissingMounts
        .filter((m, i, arr) => arr.findIndex((x) => x.hostSource === m.hostSource) === i)
        .map((m) => `      - ${m.hostSource}:${m.recommendedMusePath}   # used by ${m.appName}`)
        .join('\n');
      dockerComposeFixes.push({
        title: `Mount ${uniqueHostSources.length} missing host folder${uniqueHostSources.length === 1 ? '' : 's'} into Muse 360`,
        detail: `Muse 360 inspected your sibling containers and found host folders that are not mounted into Muse yet.`,
        composeSnippet: `services:\n  muse:\n    volumes:\n${lines}`,
        unraidHint: `Add Path mapping(s) in Unraid for ${uniqueHostSources.join(', ')}, then restart Muse 360 (your setup progress is saved).`,
      });
    }
  }

  // Unraid-specific hardlink diagnostics:
  // 1. Mixing /mnt/user/<share> (shfs FUSE) with /mnt/cache/<share> or /mnt/user0/<share> breaks hardlinks (EXDEV).
  if (unraidMixedRoots.length > 0) {
    const first = unraidMixedRoots[0]!;
    const canonical = `/mnt/user/${first.share}`;
    dockerComposeFixes.push({
      title: `Unraid hardlink mismatch on share “${first.share}” (/mnt/user vs /mnt/cache or /mnt/user0)`,
      detail: `Muse 360 mounts ${first.museSource}, while ${[...new Set(unraidMixedRoots.map((x) => x.appName))].join(', ')} mount${unraidMixedRoots.length === 1 ? 's' : ''} ${first.peerSource}. Mixing /mnt/user (FUSE) with /mnt/cache or /mnt/user0 crosses filesystem boundaries and forces slow full copies instead of instant hardlinks.`,
      composeSnippet: `# Use the same Unraid host path across Muse 360 and ${first.appName}:\n- ${canonical}:/media`,
      unraidHint: `On Unraid, set Host Path to ${canonical} on BOTH Muse360 and ${first.appName} (avoid mixing /mnt/user and /mnt/cache or /mnt/user0).`,
    });
  }

  // 2. Separate /mnt/user/* mounts on Muse itself (e.g. /mnt/user/movies + /mnt/user/downloads) cannot hardlink across bind mounts.
  const selfUnraidShares = selfMediaBinds.filter((b) => b.unraid && b.unraid.root === '/mnt/user');
  if (selfUnraidShares.length >= 2) {
    const distinctShares = [...new Set(selfUnraidShares.map((b) => b.unraid!.share))];
    if (distinctShares.length >= 2) {
      dockerComposeFixes.push({
        title: 'Unraid hardlink tip: combine separate /mnt/user shares under one parent share',
        detail: `Muse 360 has ${distinctShares.length} separate Unraid share mounts (${distinctShares.map((s) => `/mnt/user/${s}`).join(', ')}). Linux/Docker cannot create hardlinks across separate bind mounts — imports will copy instead of hardlinking.`,
        composeSnippet: `# Recommended TRaSH Guides Unraid layout (one unified share):\n- /mnt/user/data:/media\n# With subfolders: /mnt/user/data/torrents, /mnt/user/data/usenet, /mnt/user/data/media/{movies,tv,music}`,
        unraidHint: 'For instant zero-space hardlinks on Unraid, place downloads and media under one share (e.g. /mnt/user/data) and map /mnt/user/data → /media across Muse360 and your download clients.',
      });
    }
  }

  const isolatedApps = apps.filter((a) => a.networkStatus === 'separate-network');
  if (isolatedApps.length > 0 && selfInsp) {
    const targetNet = isolatedApps[0]!.peerNetworks.find((n) => n !== 'bridge' && n !== 'host' && n !== 'none') ?? isolatedApps[0]!.peerNetworks[0];
    if (targetNet) {
      const isMacvlan = MACVLAN_NET_RE.test(targetNet);
      dockerComposeFixes.push({
        title: isMacvlan
          ? `Unraid custom network “${targetNet}” detected for ${isolatedApps.map((a) => a.name).join(', ')}`
          : `Connect Muse 360 to Docker network “${targetNet}”`,
        detail: isMacvlan
          ? `${isolatedApps.map((a) => a.name).join(', ')} use Unraid’s custom ${targetNet} (macvlan/ipvlan) network. Enable “Host access to custom networks” in Unraid Settings → Docker (or move containers to a shared custom bridge network).`
          : `${isolatedApps.map((a) => a.name).join(', ')} run on Docker network “${targetNet}”, which Muse 360 is not attached to.`,
        composeSnippet: isMacvlan
          ? `# Unraid Settings -> Docker -> Host access to custom networks: Enabled\n# Or attach all media containers to one custom bridge network (e.g. docker network create media_net)`
          : `services:\n  muse:\n    networks:\n      - default\n      - ${targetNet}\n\nnetworks:\n  ${targetNet}:\n    external: true`,
        unraidHint: isMacvlan
          ? `On Unraid, either enable “Host access to custom networks” (Settings → Docker) so bridge containers can reach ${targetNet} IPs, or set Network Type on Muse360 and your apps to a shared custom bridge.`
          : `On Unraid, set Muse360’s Network Type to “${targetNet}” so it can reach ${isolatedApps.map((a) => a.containerName).join(', ')} by container name.`,
      });
    }
  }

  return {
    available: true,
    socketMounted: sockInfo.socketMounted,
    viaProxy: sockInfo.viaProxy,
    selfContainer: selfInsp
      ? {
          id: selfInsp.Id,
          name: selfInsp.Name.replace(/^\/+/, ''),
          networks: Object.keys(selfInsp.NetworkSettings?.Networks ?? {}),
          mounts: selfMounts
            .filter((m) => m.Type === 'bind' && m.Source && m.Destination && !CONFIG_DEST_RE.test(m.Destination))
            .map((m) => ({ source: m.Source, destination: m.Destination, rw: m.RW !== false })),
        }
      : null,
    apps,
    dockerComposeFixes,
  };
}

export type DockerAutoConfigOverride = {
  url?: string;
  username?: string;
  password?: string;
  apiKey?: string;
  category?: string;
};

export type DockerAutoConfigResultItem = {
  containerId: string;
  name: string;
  kind: DockerAppKind;
  category: DockerAppCategory;
  status: 'configured' | 'staged' | 'already-configured' | 'needs-credentials' | 'failed';
  detail: string;
  pathMappingsAdded?: number;
  rootFoldersMapped?: number;
};

/**
 * 1-click Auto-Configure: re-reads secrets server-side (never exposed to browser), tests & connects
 * Prowlarr/Jackett indexers, download clients + exact path mappings, and stages *arr imports with
 * exact mathematically computed rootFolderMaps!
 */
export async function runDockerAutoConfig(
  db: pg.Pool,
  input: {
    containerIds?: string[];
    overrides?: Record<string, DockerAutoConfigOverride>;
    enqueueImports?: boolean;
  },
  opts: { transport?: DockerTransport; fetch?: typeof fetch; env?: Record<string, string | undefined>; selfHostname?: string } = {},
): Promise<{
  results: DockerAutoConfigResultItem[];
  summary: { configured: number; staged: number; pathMappingsAdded: number; indexersAdded: number; failed: number };
  dockerComposeFixes: DockerDiscoveryReport['dockerComposeFixes'];
}> {
  const sockInfo = detectDockerSocketInfo(opts.env);
  if (!opts.transport && (!sockInfo.endpoint || (sockInfo.socketMounted && !sockInfo.readable))) {
    throw new Error('Docker auto-configuration is unavailable (Docker socket is not mounted or readable).');
  }
  const transport = opts.transport ?? createDockerTransport(sockInfo.endpoint!);
  const discovery = await discoverDockerStack(db, { transport, env: opts.env, selfHostname: opts.selfHostname });
  if (!discovery.available) throw new Error(discovery.error || 'Could not reach Docker Engine API.');

  const selectedIds = input.containerIds?.length ? new Set(input.containerIds) : null;
  const targets = selectedIds ? discovery.apps.filter((a) => selectedIds.has(a.containerId)) : discovery.apps;
  const selfMounts: DockerMount[] = (discovery.selfContainer?.mounts ?? []).map((m) => ({
    Type: 'bind',
    Source: m.source,
    Destination: m.destination,
    RW: m.rw,
  }));
  const fetchImpl = opts.fetch ?? fetch;

  const results: DockerAutoConfigResultItem[] = [];
  let configuredCount = 0;
  let stagedCount = 0;
  let pathMappingsAdded = 0;
  let indexersAdded = 0;
  let failedCount = 0;
  const toEnqueueIds: string[] = [];

  const upsertPathMapping = async (clientId: string | null, remote: string, local: string): Promise<boolean> => {
    const cleanRemote = normalizeRootPath(remote);
    const cleanLocal = normalizeRootPath(local);
    if (!cleanRemote || !cleanLocal || cleanRemote === cleanLocal) return false;
    const probe = await probeLocalDirectory(cleanLocal);
    if (!probe.readable) return false;
    const existing = await pathMappings(db);
    if (existing.some((x) => x.clientId === clientId && normalizeRootPath(x.remote) === cleanRemote && normalizeRootPath(x.local) === cleanLocal)) {
      return false;
    }
    const filtered = existing.filter((x) => !(x.clientId === clientId && normalizeRootPath(x.remote) === cleanRemote));
    const row: PathMapping = { id: randomUUID(), clientId, remote: cleanRemote, local: cleanLocal };
    await setSetting(db, 'pathMappings', [...filtered, row]);
    return true;
  };

  for (const app of targets) {
    const override = input.overrides?.[app.containerId] ?? {};
    const insp = await transport.getJson<DockerContainerInspect>(`/containers/${encodeURIComponent(app.containerId)}/json`).catch(() => null);
    if (!insp) {
      results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'failed', detail: 'Container disappeared during setup.' });
      failedCount++;
      continue;
    }

    const spec = APP_SPECS.find((s) => s.kind === app.kind)!;
    const extracted = await extractAppConfig(transport, spec, insp, selfMounts);
    const effectiveUrl = (override.url?.trim() || app.url || '').replace(/\/+$/, '');
    const apiKey = override.apiKey?.trim() || extracted.apiKey;
    const username = override.username?.trim() || extracted.username;
    const password = override.password || extracted.password;

    try {
      // 1. Prowlarr / Jackett -> import all indexers
      if (app.kind === 'prowlarr' || app.kind === 'jackett') {
        if (!effectiveUrl || !apiKey) {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'needs-credentials', detail: 'Enter URL and API key to import indexers.' });
          continue;
        }
        const existingRows = (await db.query<{ settings: { url?: string } }>(`select settings from indexer`)).rows;
        const existingUrls = new Set(existingRows.map((r) => String(normalizeSettingsUrlSecrets(r.settings ?? {}).url ?? '').toLowerCase()).filter(Boolean));
        let added = 0;
        if (app.kind === 'prowlarr') {
          const res = await prowlarrInspect({ url: effectiveUrl, apiKey, fetch: fetchImpl });
          for (const i of res.indexers) {
            const norm = normalizeSettingsUrlSecrets({ url: i.url, apiKey: i.apiKey });
            const key = String(norm.url ?? i.url).toLowerCase();
            if (existingUrls.has(key)) continue;
            existingUrls.add(key);
            await db.query(
              `insert into indexer (name, implementation, settings, options, priority) values ($1, $2, $3, $4, $5)`,
              [i.name, i.kind, sealFields(norm), sealFields({ ...(i.options ?? {}), managedBy: 'prowlarr' }), i.priority ?? 25],
            );
            added++;
          }
          // Also save Prowlarr live sync config so it stays synced automatically.
          await setSetting(db, 'indexer.prowlarrSync', sealFields({ url: effectiveUrl, apiKey, enabled: true }));
          indexersAdded += added;
          configuredCount++;
          results.push({
            containerId: app.containerId,
            name: app.name,
            kind: app.kind,
            category: app.category,
            status: 'configured',
            detail: added > 0 ? `Imported ${added} of ${res.indexers.length} indexers from Prowlarr and enabled live sync.` : `Prowlarr verified (${res.indexers.length} indexers already present).`,
          });
        } else {
          const list = await jackettIndexers({ url: effectiveUrl, apiKey, fetch: fetchImpl });
          for (const i of list) {
            const norm = normalizeSettingsUrlSecrets({ url: i.url, apiKey: i.apiKey });
            const key = String(norm.url ?? i.url).toLowerCase();
            if (existingUrls.has(key)) continue;
            existingUrls.add(key);
            await db.query(
              `insert into indexer (name, implementation, settings, options) values ($1, $2, $3, $4)`,
              [i.name, i.kind, sealFields(norm), sealFields({ managedBy: 'jackett', minimumSeeders: i.privacy === 'private' ? 1 : 2 })],
            );
            added++;
          }
          indexersAdded += added;
          configuredCount++;
          results.push({
            containerId: app.containerId,
            name: app.name,
            kind: app.kind,
            category: app.category,
            status: 'configured',
            detail: added > 0 ? `Imported ${added} Jackett tracker${added === 1 ? '' : 's'}.` : 'Jackett verified (trackers already imported).',
          });
        }
        continue;
      }

      // 2. Download Clients -> connect/enable + auto-create mathematically computed path mappings
      if (app.category === 'client') {
        if (!effectiveUrl) {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'failed', detail: 'Container is on a separate Docker network with no reachable port.' });
          failedCount++;
          continue;
        }
        const needsKey = app.kind === 'sabnzbd' || app.kind === 'slskd';
        if (needsKey && !apiKey) {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'needs-credentials', detail: `Enter ${app.name} API key to connect.` });
          continue;
        }
        if (!needsKey && !extracted.authBypass && !password && app.authStatus === 'needs-password') {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'needs-credentials', detail: `Enter ${app.name} password to connect.` });
          continue;
        }

        const settings: Record<string, unknown> = { url: effectiveUrl };
        if (username) settings.username = username;
        if (password) settings.password = password;
        if (apiKey) settings.apiKey = apiKey;
        const explicitCategory = override.category?.trim();
        const cleanSettings = normalizeSettingsUrlSecrets(settings);

        // Test live API before saving (and discover existing Movies/TV/Music categories automatically)!
        const testRow = { id: '', name: app.name, implementation: app.kind, settings: cleanSettings, options: {}, enabled: true, category: explicitCategory ?? '' } as IntegrationRow;
        const report = await auditDownloadClient(db, testRow, fetchImpl);
        if (!report.reachable) {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'failed', detail: report.error || `Could not reach ${app.name} at ${effectiveUrl}.` });
          failedCount++;
          continue;
        }

        const matchedCats = autoMatchCategories(report.availableCategories);
        const hasMatchedCats = Object.keys(matchedCats).length > 0;
        const fallbackCategory = explicitCategory || (hasMatchedCats ? '' : 'muse');

        // Upsert (unlock existing paused/imported client of same implementation/name, or insert new).
        const existing = await db.query<{ id: string; options: Record<string, unknown> | null; category: string | null }>(
          `select id, options, category from download_client where lower(implementation) = lower($1) order by enabled asc, created_at asc limit 1`,
          [app.kind],
        );
        let clientId: string;
        if (existing.rows[0]) {
          clientId = existing.rows[0].id;
          const prevCats = clientCategories({ options: existing.rows[0].options ?? undefined });
          const mergedCats = normalizeClientCategories({ ...matchedCats, ...prevCats });
          const nextOpts = Object.keys(mergedCats).length ? { categories: mergedCats } : {};
          const nextCategory = explicitCategory
            ?? (Object.keys(mergedCats).length >= 3 && existing.rows[0].category === 'muse' ? '' : (existing.rows[0].category || fallbackCategory));
          await db.query(
            `update download_client set settings = $2, enabled = true, category = $3, options = coalesce(options, '{}'::jsonb) || $4::jsonb where id = $1`,
            [clientId, sealFields(cleanSettings), nextCategory, JSON.stringify(nextOpts)],
          );
        } else {
          const initialOpts = hasMatchedCats ? { categories: matchedCats } : {};
          const { rows: [ins] } = await db.query<{ id: string }>(
            `insert into download_client (name, implementation, settings, options, enabled, category) values ($1, $2, $3, $4::jsonb, true, $5) returning id`,
            [app.name, app.kind, sealFields(cleanSettings), JSON.stringify(initialOpts), fallbackCategory],
          );
          clientId = ins!.id;
        }

        // Auto-add mathematically computed path mappings from Docker host-mount comparison!
        let addedMaps = 0;
        for (const m of app.mounts) {
          if (m.musePath && m.mappingNeeded) {
            if (await upsertPathMapping(clientId, m.peerPath, m.musePath)) {
              addedMaps++;
              pathMappingsAdded++;
            }
          }
        }
        const matchedCatSummary = [
          matchedCats.movie ? `Movies→${matchedCats.movie}` : null,
          matchedCats.series ? `TV→${matchedCats.series}` : null,
          matchedCats.music ? `Music→${matchedCats.music}` : null,
        ].filter(Boolean).join(', ');
        configuredCount++;
        results.push({
          containerId: app.containerId,
          name: app.name,
          kind: app.kind,
          category: app.category,
          status: 'configured',
          pathMappingsAdded: addedMaps,
          detail: `Connected ${app.name}${report.version ? ` (${report.version})` : ''}${matchedCatSummary ? ` · categories: ${matchedCatSummary}` : ''}${addedMaps ? ` · auto-mapped ${addedMaps} download folder${addedMaps === 1 ? '' : 's'}` : ''}.`,
        });
        continue;
      }

      // 3. *arr Migration Apps (Sonarr / Radarr / Lidarr) -> probe, compute exact rootFolderMap, persist in /api/import/staged!
      if (app.kind === 'sonarr' || app.kind === 'radarr' || app.kind === 'lidarr') {
        if (!effectiveUrl || !apiKey) {
          results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'needs-credentials', detail: `Enter ${app.name} API key to stage import.` });
          continue;
        }
        const probeFn = app.kind === 'sonarr' ? probeSonarr : app.kind === 'radarr' ? probeRadarr : probeLidarr;
        const probe = await probeFn({ url: effectiveUrl, apiKey, fetch: fetchImpl });

        // Compute exact rootFolderMap by matching each *arr rootFolder against Docker mount mappings!
        const rootFolderMap: Record<string, string> = {};
        const sortedMounts = [...app.mounts].filter((m) => m.musePath).sort((a, b) => b.peerPath.length - a.peerPath.length);
        for (const rf of probe.rootFolders) {
          const rfNorm = normalizeRootPath(rf.path);
          const hit = sortedMounts.find((m) => rfNorm === m.peerPath || rfNorm.startsWith(m.peerPath === '/' ? '/' : `${m.peerPath}/`));
          if (hit?.musePath) {
            const tail = rfNorm === hit.peerPath ? '' : rfNorm.slice(hit.peerPath.length).replace(/^\/+/, '');
            const mapped = tail ? posix.join(hit.musePath, tail) : hit.musePath;
            if (mapped !== rfNorm) rootFolderMap[rfNorm] = mapped;
          }
        }

        const stageInput: EnqueueServiceInput & {
          version?: string;
          rootFolders?: string[];
          downloadClients?: typeof probe.downloadClients;
          remotePathMappings?: typeof probe.remotePathMappings;
        } = {
          app: app.kind,
          label: probe.instanceName || app.name,
          url: effectiveUrl,
          apiKey,
          keepSyncing: true,
          ...(Object.keys(rootFolderMap).length ? { rootFolderMap } : {}),
          estimatedCounts: probe.counts,
          maskedSecrets: probe.maskedSecrets,
          warnings: probe.warnings,
          version: probe.version,
          rootFolders: probe.rootFolders.map((r) => r.path),
          downloadClients: probe.downloadClients,
          remotePathMappings: probe.remotePathMappings,
        };

        const saved = await saveStagedService(db, stageInput);
        if (saved.item?.id && !saved.duplicate) toEnqueueIds.push(saved.item.id);
        if (!saved.duplicate) stagedCount++;
        const mappedCount = Object.keys(rootFolderMap).length;
        results.push({
          containerId: app.containerId,
          name: app.name,
          kind: app.kind,
          category: app.category,
          status: saved.duplicate ? 'already-configured' : 'staged',
          rootFoldersMapped: mappedCount,
          detail: saved.duplicate
            ? `${app.name} is already staged.`
            : `Verified ${app.name} v${probe.version} and saved to import queue${mappedCount ? ` (${mappedCount} folder path${mappedCount === 1 ? '' : 's'} auto-mapped from Docker mounts)` : ''}.`,
        });
        continue;
      }

      // 4. Seerr / Tautulli (if config mount is visible inside Muse)
      if (app.kind === 'seerr' && extracted.configPathInMuse) {
        const saved = await saveStagedService(db, { app: 'seerr', label: app.name, configDir: extracted.configPathInMuse, keepSyncing: true });
        if (saved.item?.id && !saved.duplicate) toEnqueueIds.push(saved.item.id);
        if (!saved.duplicate) stagedCount++;
        results.push({
          containerId: app.containerId,
          name: app.name,
          kind: app.kind,
          category: app.category,
          status: saved.duplicate ? 'already-configured' : 'staged',
          detail: saved.duplicate ? `${app.name} is already staged.` : `Staged ${app.name} from ${extracted.configPathInMuse}.`,
        });
        continue;
      }

      // 5. Media servers (Plex if token extracted/provided; Jellyfin/Emby if override apiKey provided)
      if (app.category === 'server') {
        const plexToken = override.apiKey?.trim() || extracted.token;
        if (app.kind === 'plex' && effectiveUrl && plexToken) {
          const existing = await db.query<{ id: string }>(`select id from media_server where kind = 'plex' limit 1`);
          const folderMaps = app.mounts
            .filter((m) => m.musePath && m.mappingNeeded)
            .map((m) => ({ from: m.musePath!, to: m.peerPath }));
          if (!existing.rowCount) {
            await db.query(
              `insert into media_server (kind, name, settings) values ('plex', $1, $2)`,
              [app.name, sealFields({ url: effectiveUrl, token: plexToken, ...(folderMaps.length ? { folders: folderMaps } : {}) })],
            );
            configuredCount++;
            results.push({
              containerId: app.containerId,
              name: app.name,
              kind: app.kind,
              category: app.category,
              status: 'configured',
              pathMappingsAdded: folderMaps.length,
              detail: `Connected ${app.name}${folderMaps.length ? ` with ${folderMaps.length} folder mapping${folderMaps.length === 1 ? '' : 's'}` : ''}.`,
            });
          } else {
            results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'already-configured', detail: `${app.name} is already connected.` });
          }
          continue;
        }
        if ((app.kind === 'jellyfin' || app.kind === 'emby') && effectiveUrl && apiKey) {
          const existing = await db.query<{ id: string }>(`select id from media_server where kind = $1 limit 1`, [app.kind]);
          const folderMaps = app.mounts
            .filter((m) => m.musePath && m.mappingNeeded)
            .map((m) => ({ from: m.musePath!, to: m.peerPath }));
          if (!existing.rowCount) {
            await db.query(
              `insert into media_server (kind, name, settings) values ($1, $2, $3)`,
              [app.kind, app.name, sealFields({ url: effectiveUrl, apiKey, ...(folderMaps.length ? { folders: folderMaps } : {}) })],
            );
            configuredCount++;
            results.push({
              containerId: app.containerId,
              name: app.name,
              kind: app.kind,
              category: app.category,
              status: 'configured',
              pathMappingsAdded: folderMaps.length,
              detail: `Connected ${app.name}${folderMaps.length ? ` with ${folderMaps.length} folder mapping${folderMaps.length === 1 ? '' : 's'}` : ''}.`,
            });
          } else {
            results.push({ containerId: app.containerId, name: app.name, kind: app.kind, category: app.category, status: 'already-configured', detail: `${app.name} is already connected.` });
          }
          continue;
        }
        results.push({
          containerId: app.containerId,
          name: app.name,
          kind: app.kind,
          category: app.category,
          status: 'needs-credentials',
          detail: app.kind === 'plex' ? 'Connect via Sign in with Plex on the Media server step.' : `Enter ${app.name} API key or credentials to connect.`,
        });
      }
    } catch (err) {
      failedCount++;
      results.push({
        containerId: app.containerId,
        name: app.name,
        kind: app.kind,
        category: app.category,
        status: 'failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Optionally kick off newly staged imports immediately if requested.
  if (input.enqueueImports && toEnqueueIds.length > 0) {
    const rawStaged = (await getSetting<{ id: string; app: EnqueueServiceInput['app']; label: string; config: Record<string, unknown>; keepSyncing: boolean; counts: Record<string, number>; maskedSecrets: number; unsupported: string[]; warnings: string[] }[]>(db, 'importQueue.staged')) ?? [];
    const pick = rawStaged.filter((s) => toEnqueueIds.includes(s.id));
    if (pick.length > 0) {
      await enqueueImportServices(
        db,
        pick.map((s) => ({
          app: s.app,
          label: s.label,
          ...(typeof s.config.url === 'string' ? { url: s.config.url } : {}),
          ...(typeof s.config.apiKey === 'string' ? { apiKey: s.config.apiKey } : {}),
          ...(typeof s.config.configDir === 'string' ? { configDir: s.config.configDir } : {}),
          ...(s.config.rootFolderMap ? { rootFolderMap: s.config.rootFolderMap as Record<string, string> } : {}),
          keepSyncing: s.keepSyncing,
          estimatedCounts: s.counts,
          maskedSecrets: s.maskedSecrets,
          unsupported: s.unsupported,
          warnings: s.warnings,
        })),
        { startImmediately: true },
      );
      const sent = new Set(pick.map((s) => s.id));
      await setSetting(db, 'importQueue.staged', sealFields(rawStaged.filter((s) => !sent.has(s.id))));
    }
  }

  if (configuredCount > 0 || stagedCount > 0) {
    await logActivity(db, {
      kind: 'config',
      message: `Docker 1-click auto-setup: ${configuredCount} connected, ${stagedCount} staged for import${pathMappingsAdded ? `, ${pathMappingsAdded} path mappings added` : ''}`,
    });
  }

  return {
    results,
    summary: {
      configured: configuredCount,
      staged: stagedCount,
      pathMappingsAdded,
      indexersAdded,
      failed: failedCount,
    },
    dockerComposeFixes: discovery.dockerComposeFixes,
  };
}
