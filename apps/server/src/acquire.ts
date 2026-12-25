import { explainFailure } from './explain.ts';
import { createHash } from 'node:crypto';
import { access, copyFile, link, lstat, mkdir, readdir, realpath, rename, rm, rmdir, stat, statfs, unlink, utimes } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { basename, dirname, extname, join, relative, resolve as resolvePath, sep } from 'node:path';
import tls from 'node:tls';
import { createDownloadClient, createIndexer, IndexerError, isLiveFetch, joinRemotePath, markLiveFetch, NewznabIndexer, nzbSizeBytes, resolveTorrent, torrentSizeBytes, type AddRequest, type DownloadClient, type IndexerCaps, type IndexerRelease, type QueueItem } from '@muse/acquire';
import { cachedJson, type MovieReleaseDates } from '@muse/cache';
import { parse } from '@muse/parser';
import { evaluate, isUpgrade, label, preset, rank, sizeCapMb, upgradesWanted, type Candidate, type Context, type CurrentFile, type IndexerFlag, type MusicFormat, type QualityTarget, type Ranked } from '@muse/quality';
import type pg from 'pg';
import { CLIENT_OPTIONS, getConfig, INDEXER_OPTIONS, normalizeClientCategories, type ClientCategories, type ClientOptions, type Config, type IndexerOptions } from './config.ts';
import { dispatchAutomationHooks } from './hooks.ts';
import { canQueryIndexer, evaluateHitAndRun, recordIndexerGrab, recordIndexerGrabById, recordIndexerOutcome, reserveIndexerSlot } from './indexer-health.ts';
import { classifySampleOrCorrupt, evaluatePreImportQuality, isExcludedVideoSubdir } from './import-decision.ts';
import { enqueue, getSetting, logActivity, logHook, publish, raise, resolve, setSetting } from './jobs.ts';
import { mergeMediaInfo, probeFile, type MediaInfo } from './mediainfo.ts';
import { mapMusicFiles } from './music.ts';
import {
  applySelfHealedPathMapping,
  discoverClientPathMapping,
  DOWNLOAD_FOLDER_HINT_RE,
  findMatchingPathMapping,
  localPath,
  mapPath,
  pathMappings,
  readContainerUserMounts,
  type PathMapping,
} from './path-healing.ts';
import { isPathInside, isRunningInContainer, normalizeRootPath, sanitizeFilenameSegment } from './paths.ts';
import { mapFileUnits } from './scanner.ts';
import { probeLocalDirectory, suggestLocalPathForRemote } from './storage-audit.ts';
import { findSubtitleArchives, unpackDownloadArchives } from './unpack.ts';
import { canonicalToScene, getSceneMappings, sceneToCanonical, type SceneMappingRule } from './xem.ts';

type Fetch = typeof fetch;
export type IntegrationRow = {
  id: string;
  name: string;
  implementation: string;
  settings: Record<string, unknown>;
  options?: Record<string, unknown>;
  enabled: boolean;
  category?: string;
  priority?: number;
  caps?: IndexerCaps | null;
  caps_fetched_at?: Date | string | null;
};

const CF_CLEARANCE_TTL_MS = 15 * 60_000;
const MAX_PROXY_RESPONSE_BYTES = 16 * 1024 * 1024;
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const cfClearanceCache = new Map<string, { cookie: string; userAgent?: string; expiresAt: number }>();

function normalizeFlareSolverrUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(trimmed);
    if (u.pathname === '/' || u.pathname === '') {
      u.pathname = '/v1';
      return u.toString();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

/** Unwraps Chromium's HTML-wrapped XML response returned by FlareSolverr (e.g. `<pre>` or `#webkit-xml-viewer-source-xml`). */
export function unwrapFlareSolverrBody(body: string): string {
  const trimmed = body.trim();
  if (/^<\?xml\b|^<rss\b|^<caps\b|^<error\b/i.test(trimmed)) return body;
  const xmlViewerStart = /<div[^>]+id=["']webkit-xml-viewer-source-xml["'][^>]*>/i.exec(body);
  if (xmlViewerStart) {
    const rest = body.slice(xmlViewerStart.index + xmlViewerStart[0].length);
    const rootEnd = /<\/(?:rss|caps|error)\s*>/i.exec(rest);
    if (rootEnd) return rest.slice(0, rootEnd.index + rootEnd[0].length).trim();
    const lastDiv = rest.lastIndexOf('</div>');
    if (lastDiv > 0) return rest.slice(0, lastDiv).trim();
  }
  const pre = /<pre(?:\s[^>]*)?>([\s\S]*?)<\/pre>/i.exec(body);
  if (pre?.[1]) {
    const decoded = pre[1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .trim();
    if (/^<\?xml\b|^<rss\b|^<caps\b|^<error\b/i.test(decoded)) return decoded;
  }
  return body;
}

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

function bodyToBuffer(body: RequestInit['body']): Buffer | undefined {
  if (body == null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  return undefined;
}

/** Single-hop HTTP/HTTPS request routed through an HTTP or HTTPS proxy (using CONNECT tunnel for HTTPS targets). */
function proxyHttpFetchOnce(proxyRaw: string, urlStr: string, init?: RequestInit, maxBytes = MAX_PROXY_RESPONSE_BYTES): Promise<Response> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const ok = (r: Response) => { if (!settled) { settled = true; resolvePromise(r); } };
    const fail = (err: unknown) => { if (!settled) { settled = true; rejectPromise(err); } };

    let proxy: URL;
    let target: URL;
    try {
      proxy = new URL(proxyRaw);
      target = new URL(urlStr);
    } catch (err) {
      fail(err);
      return;
    }
    if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
      fail(new Error(`Unsupported proxy scheme: ${proxy.protocol}`));
      return;
    }
    const proxyHost = stripIpv6Brackets(proxy.hostname);
    const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
    const proxyReqFn = proxy.protocol === 'https:' ? https.request : http.request;
    const proxyAuth = (proxy.username || proxy.password)
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : undefined;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    const signal = init?.signal;
    const reqBody = bodyToBuffer(init?.body);
    if (reqBody && !headers['content-length']) headers['content-length'] = String(reqBody.byteLength);

    const handleIncoming = (res: http.IncomingMessage) => {
      const contentLength = Number(res.headers['content-length'] ?? '');
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        res.destroy();
        fail(new Error(`Proxied response exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MB)`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on('data', (c: Buffer) => {
        total += c.length;
        if (total > maxBytes) {
          res.destroy();
          fail(new Error(`Proxied response exceeds maximum size (${Math.round(maxBytes / (1024 * 1024))} MB)`));
          return;
        }
        chunks.push(c);
      });
      res.on('error', fail);
      res.on('end', () => {
        try {
          const status = res.statusCode ?? 502;
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else if (v !== undefined) {
              resHeaders.set(k, v);
            }
          }
          const body = NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks);
          ok(new Response(body, { status, headers: resHeaders }));
        } catch (err) {
          fail(err);
        }
      });
    };

    if (target.protocol === 'http:') {
      const req = proxyReqFn({
        host: proxyHost,
        port: proxyPort,
        ...(proxy.protocol === 'https:' && isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
        method,
        path: target.href,
        headers: { ...headers, host: target.host, ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}) },
        signal: signal ?? undefined,
      }, handleIncoming);
      req.on('error', fail);
      if (reqBody) req.write(reqBody);
      req.end();
      return;
    }

    const targetHost = stripIpv6Brackets(target.hostname);
    const targetPort = Number(target.port || 443);
    const connectAuthority = isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const connectReq = proxyReqFn({
      host: proxyHost,
      port: proxyPort,
      ...(proxy.protocol === 'https:' && isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
      method: 'CONNECT',
      path: connectAuthority,
      headers: { host: connectAuthority, ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}) },
      signal: signal ?? undefined,
    });
    connectReq.on('error', fail);
    connectReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`HTTP proxy CONNECT failed (${connectRes.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        ...(isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      });
      const destroyTunnel = () => {
        if (!tlsSocket.destroyed) tlsSocket.destroy();
        if (!socket.destroyed) socket.destroy();
      };
      tlsSocket.on('error', (err) => {
        destroyTunnel();
        fail(err);
      });
      const innerReq = https.request({
        host: targetHost,
        port: targetPort,
        method,
        path: `${target.pathname}${target.search}`,
        headers: { ...headers, host: target.host },
        agent: false,
        createConnection: () => tlsSocket,
        signal: signal ?? undefined,
      }, (res) => {
        res.once('close', destroyTunnel);
        handleIncoming(res);
      });
      innerReq.on('error', (err) => {
        destroyTunnel();
        fail(err);
      });
      if (reqBody) innerReq.write(reqBody);
      innerReq.end();
    });
    connectReq.end();
  });
}

/** Routes an HTTP/HTTPS request through an HTTP(S) proxy with bounded redirect following and response size limits. */
export async function proxyHttpFetch(proxyRaw: string, urlStr: string, init?: RequestInit, maxBytes = MAX_PROXY_RESPONSE_BYTES): Promise<Response> {
  const redirectMode = init?.redirect ?? 'follow';
  let currentUrl = urlStr;
  let currentInit = init;
  for (let hop = 0; hop < 6; hop++) {
    const res = await proxyHttpFetchOnce(proxyRaw, currentUrl, currentInit, maxBytes);
    if (redirectMode === 'manual') return res;
    if (res.status < 300 || res.status >= 400) return res;
    const loc = res.headers.get('location');
    if (!loc) return res;
    if (redirectMode === 'error') throw new Error(`Proxied request redirected (${res.status})`);
    const prev = new URL(currentUrl);
    const next = new URL(loc, prev);
    const nextHeaders = new Headers(currentInit?.headers);
    if (next.origin !== prev.origin) {
      nextHeaders.delete('authorization');
      nextHeaders.delete('cookie');
    }
    const method = (currentInit?.method ?? 'GET').toUpperCase();
    const dropBody = res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST');
    currentUrl = next.toString();
    currentInit = {
      ...currentInit,
      headers: nextHeaders,
      ...(dropBody ? { method: 'GET', body: undefined } : {}),
    };
  }
  throw new Error('Proxied request redirected too many times');
}

/**
 * Wraps fetch with direct HTTP(S) proxy support and FlareSolverr fallback for Cloudflare-protected Torznab/Newznab endpoints.
 * Caches solved `cf_clearance` cookies per (origin, proxy) and unwraps Chromium's HTML-wrapped XML responses.
 */
export function wrapIndexerFetch(
  baseFetch: Fetch = fetch,
  opts: { flaresolverrUrl?: string; proxyUrl?: string } = {},
): Fetch {
  const rawSolver = opts.flaresolverrUrl?.trim();
  const solver = rawSolver ? normalizeFlareSolverrUrl(rawSolver) : '';
  const proxy = opts.proxyUrl?.trim();
  if (!solver && !proxy) return baseFetch;

  const liveTransport = isLiveFetch(baseFetch);
  const directFetch = (urlStr: string, input: string | URL | Request, init?: RequestInit) => {
    if (proxy && liveTransport && /^https?:\/\//i.test(urlStr)) {
      const mergedInit: RequestInit = input instanceof Request
        ? {
            method: init?.method ?? input.method,
            headers: init?.headers ?? input.headers,
            signal: init?.signal ?? input.signal,
            redirect: init?.redirect ?? input.redirect,
            body: init?.body,
          }
        : (init ?? {});
      return proxyHttpFetch(proxy, urlStr, mergedInit);
    }
    return baseFetch(input, init);
  };

  const wrappedFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let origin = '';
    try { origin = new URL(urlStr).origin; } catch { origin = ''; }
    const cacheKey = origin ? `${origin}\0${proxy ?? ''}` : '';

    // Inject cached Cloudflare clearance cookie + User-Agent when available for this (origin, proxy).
    const cached = cacheKey ? cfClearanceCache.get(cacheKey) : undefined;
    let nextInit = init;
    if (cached && cached.expiresAt > Date.now()) {
      const merged = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!merged.has('cookie') && cached.cookie) merged.set('cookie', cached.cookie);
      if (cached.userAgent) merged.set('user-agent', cached.userAgent);
      nextInit = { ...init, headers: merged };
    } else if (cached && cacheKey) {
      cfClearanceCache.delete(cacheKey);
    }

    const direct = await directFetch(urlStr, input, nextInit);
    if (!solver || method !== 'GET' || (direct.status !== 403 && direct.status !== 503)) return direct;

    const cfMitigated = direct.headers.get('cf-mitigated')?.toLowerCase() === 'challenge';
    const text = await direct.clone().text().catch(() => '');
    const looksCloudflare = cfMitigated || /just a moment|cf-challenge|challenge-platform|cloudflare/i.test(text);
    if (!looksCloudflare) return direct;

    // Cached clearance cookie is stale if Cloudflare still challenged us.
    if (cacheKey) cfClearanceCache.delete(cacheKey);

    const payload: Record<string, unknown> = {
      cmd: 'request.get',
      url: urlStr,
      maxTimeout: 30_000,
      ...(proxy ? { proxy: { url: proxy } } : {}),
    };
    const solved = await baseFetch(solver, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(35_000),
    }).catch(() => null);
    if (!solved || !solved.ok) return direct;
    const json = (await solved.json().catch(() => null)) as {
      status?: string;
      solution?: {
        status?: number;
        response?: string;
        headers?: Record<string, string>;
        cookies?: { name?: string; value?: string }[];
        userAgent?: string;
      };
    } | null;
    if (json?.status !== 'ok' || typeof json.solution?.response !== 'string') return direct;

    let solvedCookieStr = '';
    if (Array.isArray(json.solution.cookies) && json.solution.cookies.length) {
      solvedCookieStr = json.solution.cookies
        .filter((c) => c.name && c.value !== undefined)
        .map((c) => `${c.name}=${c.value}`)
        .join('; ');
      if (cacheKey && solvedCookieStr) {
        cfClearanceCache.set(cacheKey, {
          cookie: solvedCookieStr,
          userAgent: json.solution.userAgent,
          expiresAt: Date.now() + CF_CLEARANCE_TTL_MS,
        });
      }
    }

    // For binary/redirect-manual requests (e.g. .torrent file fetches in resolveTorrent), replay directFetch
    // with the freshly solved cookie + UA so raw binary bytes and `302 -> magnet:` redirects stay intact.
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (redirectMode === 'manual' && solvedCookieStr) {
      const retryHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      retryHeaders.set('cookie', solvedCookieStr);
      if (json.solution.userAgent) retryHeaders.set('user-agent', json.solution.userAgent);
      return directFetch(urlStr, input, { ...init, headers: retryHeaders });
    }

    const unwrapped = unwrapFlareSolverrBody(json.solution.response);
    const solHeaders = json.solution.headers ?? {};
    const solContentType = Object.entries(solHeaders).find(([k]) => k.toLowerCase() === 'content-type')?.[1];
    const looksXml = unwrapped !== json.solution.response || /^<\?xml\b|^<rss\b|^<caps\b|^<error\b/i.test(unwrapped.trim());
    const contentType = looksXml ? 'application/xml; charset=utf-8' : (solContentType ?? 'application/xml; charset=utf-8');
    const status = json.solution.status ?? 200;
    return new Response(NULL_BODY_STATUSES.has(status) ? null : unwrapped, {
      status,
      headers: { 'content-type': contentType },
    });
  }) as Fetch;
  return liveTransport ? markLiveFetch(wrappedFn) : wrappedFn;
}

const CAPS_TTL_MS = 24 * 3_600_000;

export const indexerFor = (r: IntegrationRow, f?: Fetch) => {
  const opts = indexerOptions(r);
  const wrapped = (opts.flaresolverrUrl || opts.proxyUrl)
    ? wrapIndexerFetch(f ?? fetch, { flaresolverrUrl: opts.flaresolverrUrl, proxyUrl: opts.proxyUrl })
    : f;
  const freshCaps = r.caps && r.caps_fetched_at && (Date.now() - new Date(r.caps_fetched_at).getTime() < CAPS_TTL_MS)
    ? r.caps
    : undefined;
  return createIndexer(r.implementation, {
    ...(r.settings as { url: string; apiKey: string }),
    name: r.name,
    fetch: wrapped,
    ...(freshCaps ? { initialCaps: freshCaps } : {}),
  });
};

/** Persists freshly fetched `<caps>` XML data to PostgreSQL (24h TTL) so subsequent searches skip `t=caps`. */
export async function refreshIndexerCaps(
  db: pg.Pool,
  row: IntegrationRow,
  f?: Fetch,
  forceRefresh = false,
): Promise<IndexerCaps | null> {
  const idx = indexerFor(row, f);
  if (!(idx instanceof NewznabIndexer)) return null;
  if (!forceRefresh && row.caps && row.caps_fetched_at && (Date.now() - new Date(row.caps_fetched_at).getTime() < CAPS_TTL_MS)) {
    return row.caps;
  }
  const caps = await idx.caps(true);
  await db.query(`update indexer set caps = $2::jsonb, caps_fetched_at = now() where id = $1`, [row.id, JSON.stringify(caps)]).catch(() => undefined);
  row.caps = caps;
  row.caps_fetched_at = new Date();
  return caps;
}

function mediaKindCategoryRange(kind?: string | null): number {
  if (!kind) return 0;
  const k = kind.toLowerCase();
  if (k === 'movie') return 2000;
  if (k === 'series' || k === 'tv' || k === 'episode') return 5000;
  if (k === 'music' || k === 'album' || k === 'track') return 3000;
  return 0;
}

/** Resolves Newznab/Torznab category IDs for a search kind, honoring per-indexer custom categories or media-kind defaults. */
export function resolveIndexerCategories(row: IntegrationRow, kind?: string | null, caps?: IndexerCaps | null): number[] | undefined {
  const opts = indexerOptions(row);
  const configured = Array.isArray(opts.categories)
    ? opts.categories.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : [];
  const minCat = mediaKindCategoryRange(kind);
  if (configured.length > 0) {
    if (minCat > 0) {
      const scoped = configured.filter((c) => c >= minCat && c < minCat + 1000);
      if (scoped.length > 0) return scoped;
    }
    return configured;
  }
  if (minCat === 0) return undefined;
  const effectiveCaps = caps ?? row.caps;
  if (effectiveCaps?.categories?.length) {
    if (effectiveCaps.categories.some((c) => c.id === minCat)) return [minCat];
    const inRange: number[] = [];
    for (const c of effectiveCaps.categories) {
      if (c.id >= minCat && c.id < minCat + 1000) inRange.push(c.id);
      for (const s of c.subcategories ?? []) {
        if (s.id >= minCat && s.id < minCat + 1000) inRange.push(s.id);
      }
    }
    if (inRange.length > 0) return [...new Set(inRange)];
    return undefined;
  }
  return row.implementation?.toLowerCase() === 'newznab' ? [minCat] : undefined;
}
export const indexerOptions = (r: IntegrationRow): IndexerOptions => ({ ...INDEXER_OPTIONS, ...r.options });
export const clientOptions = (r: IntegrationRow): ClientOptions => ({
  ...CLIENT_OPTIONS,
  ...r.options,
  removeCompleted: effectiveRemoveCompleted(r),
  categories: normalizeClientCategories(r.options?.categories),
});

/** Maps a work/root kind (movie, series, episode, album, track, artist, music) to a download category bucket. */
export function normalizeCategoryKind(kind?: string | null): keyof ClientCategories | null {
  if (!kind) return null;
  const k = kind.toLowerCase();
  if (k === 'movie') return 'movie';
  if (k === 'series' || k === 'episode' || k === 'tv') return 'series';
  if (k === 'music' || k === 'album' || k === 'track' || k === 'artist') return 'music';
  return null;
}

/** Returns normalized per-media categories configured on a download client. */
export function clientCategories(row: Pick<IntegrationRow, 'options'>): ClientCategories {
  return normalizeClientCategories(row.options?.categories);
}

/** Resolves the category to use when grabbing or validating a specific work kind on a download client. */
export function clientCategoryFor(
  row: Pick<IntegrationRow, 'category' | 'options'>,
  workKind?: string | null,
): string | undefined {
  const cats = clientCategories(row);
  const bucket = normalizeCategoryKind(workKind);
  if (bucket && cats[bucket]) return cats[bucket];
  const fallback = row.category?.trim();
  return fallback || undefined;
}

/** Returns all active categories configured on a download client (deduplicated, preserving order). */
export function allClientCategories(row: Pick<IntegrationRow, 'category' | 'options'>): string[] {
  const cats = clientCategories(row);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (val?: string | null) => {
    const t = val?.trim();
    if (!t) return;
    const key = t.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(t);
  };
  add(cats.movie);
  add(cats.series);
  add(cats.music);
  // Only include the default fallback category if at least one media type can still fall back to it.
  const allKindsMapped = Boolean(cats.movie && cats.series && cats.music);
  if (!allKindsMapped) add(row.category);
  return ordered;
}

/** Auto-matches live client category names (e.g. movies/radarr, tv/sonarr, music/lidarr) to Muse media types. */
export function autoMatchCategories(available: string[]): ClientCategories {
  const clean = available.map((c) => c.trim()).filter(Boolean);
  if (!clean.length) return {};
  const pick = (exact: RegExp, loose: RegExp, exclude?: RegExp): string | undefined => {
    const filtered = exclude ? clean.filter((c) => !exclude.test(c)) : clean;
    return filtered.find((c) => exact.test(c)) ?? filtered.find((c) => loose.test(c));
  };
  const movie = pick(
    /^(movies?|radarr|films?)$/i,
    /^(movies?[-_ .].*|radarr[-_ .].*|.*[-_ .]movies?|.*[-_ .]radarr|4k[-_ .]?movies?|cinema)$/i,
    /tv|sonarr|series|shows?|music|lidarr/i,
  );
  const series = pick(
    /^(tv|sonarr|series|shows?|tv[-_ .]?shows?)$/i,
    /^(tv[-_ .].*|sonarr[-_ .].*|.*[-_ .]tv|.*[-_ .]sonarr|television|anime)$/i,
    /movies?|radarr|music|lidarr/i,
  );
  const music = pick(
    /^(music|lidarr|audio)$/i,
    /^(music[-_ .].*|lidarr[-_ .].*|.*[-_ .]music|.*[-_ .]lidarr|flac|albums?)$/i,
    /movies?|radarr|tv|sonarr/i,
  );
  return normalizeClientCategories({ movie, series, music });
}
export type SearchMode = 'automatic' | 'interactive' | 'rss';
const MODE_OPTION = { automatic: 'enableAutomaticSearch', interactive: 'enableInteractiveSearch', rss: 'enableRss' } as const;

/** Indexers usable right now for this kind of search (enabled, not backing off, and switched on for it). */
export async function activeIndexers(db: pg.Pool, mode: SearchMode) {
  const { rows } = await db.query<IntegrationRow>(
    `select i.id, i.name, i.implementation, i.settings, i.options, i.enabled, i.priority, i.caps, i.caps_fetched_at
     from indexer i
     left join indexer_health h on h.indexer_id = i.id
     where i.enabled
       and (i.disabled_until is null or i.disabled_until < now())
       and (i.retry_after_until is null or i.retry_after_until < now())
       and (h.cooldown_until is null or h.cooldown_until < now())
     order by i.priority, i.name`,
  );
  const now = Date.now();
  return rows.filter((r) => {
    const till = r.options?.prowlarrDisabledTill;
    if (typeof till === 'string' && Date.parse(till) > now) return false; // Prowlarr has this indexer in backoff
    return indexerOptions(r)[MODE_OPTION[mode]];
  });
}

const clientSessionCache = new Map<string, { sig: string; client: DownloadClient }>();

/** Drops cached download client adapter sessions (call after editing or deleting a client). */
export function invalidateDownloadClientCache(clientId?: string) {
  if (clientId) clientSessionCache.delete(clientId);
  else clientSessionCache.clear();
}

/**
 * Returns whether completed items on this client should be removed after a verified import.
 * Usenet clients (SABnzbd, NZBGet) default to `true` unless explicitly set `false`, preventing history bloat;
 * torrent clients default to `false` until seeding/H&R goals are met.
 */
export function effectiveRemoveCompleted(row: Pick<IntegrationRow, 'implementation' | 'options'>): boolean {
  const explicit = row.options?.removeCompleted;
  if (typeof explicit === 'boolean') return explicit;
  const impl = row.implementation.toLowerCase();
  return impl === 'sabnzbd' || impl === 'nzbget';
}

export const clientFor = (r: IntegrationRow, f?: Fetch) => {
  // Never reuse cached sessions across custom per-test mock fetch functions; cache only default/shared transport.
  if (f && f !== fetch) {
    return createDownloadClient(r.implementation, { ...(r.settings as { url: string }), fetch: f });
  }
  const sig = createHash('sha256')
    .update(r.implementation)
    .update('\0')
    .update(JSON.stringify(r.settings ?? {}))
    .digest('hex');
  const cached = clientSessionCache.get(r.id);
  if (cached && cached.sig === sig) return cached.client;
  const client = createDownloadClient(r.implementation, { ...(r.settings as { url: string }), fetch: f });
  if (r.id) {
    if (clientSessionCache.size > 100) clientSessionCache.clear();
    clientSessionCache.set(r.id, { sig, client });
  }
  return client;
};

const ROMAN_NORM_MAP: Record<string, string> = {
  ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10', xi: '11', xii: '12',
};
export const normTitle = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/^the /, '')
    .trim()
    .split(/\s+/)
    .map((tok, idx) => (idx > 0 && ROMAN_NORM_MAP[tok] ? ROMAN_NORM_MAP[tok]! : tok))
    .join(' ');
const norm = normTitle;

// ---------- Quality target for a work ----------
/** Version: an extra quality target this work also keeps a copy at (e.g. 4K next to 1080p). Null is the main copy. */
export type Version = string | null;
const sameVersion = (col: string, n: number) => `coalesce(${col}->>'version', '') = coalesce($${n}::text, '')`;

const isMusicKind = (kind: string) => kind === 'album' || kind === 'track';

/** Resolves the effective default video and music quality targets consistently across acquisition, Wanted, and diagnostic search. */
export async function defaultQualityTargets(db: pg.Pool | pg.ClientBase): Promise<{
  video: { name: string; config: QualityTarget };
  music: { name: string; config: QualityTarget };
}> {
  const { rows: [row] } = await db.query<{
    videoName: string | null;
    videoConfig: QualityTarget | null;
    musicName: string | null;
    musicConfig: QualityTarget | null;
  }>(
    `with video_def as (
       select name, config from quality_target
       where is_default
       order by (coalesce(config->>'kind', 'video') <> 'music') desc, created_at asc
       limit 1
     ),
     music_def as (
       select q.name, q.config, q.is_default, q.created_at, 0 as prio
       from quality_target q
       join setting s on s.key = 'quality.defaultMusicTargetId' and (s.value #>> '{}') = q.id::text
       where q.config->>'kind' = 'music'
       union all
       select q.name, q.config, q.is_default, q.created_at, 1 as prio
       from quality_target q
       where q.config->>'kind' = 'music'
       order by prio asc, is_default desc, created_at asc
       limit 1
     )
     select
       (select name from video_def) as "videoName",
       (select config from video_def) as "videoConfig",
       (select name from music_def) as "musicName",
       (select config from music_def) as "musicConfig"`,
  );
  const videoFallback = preset('balanced1080p');
  const musicFallback = preset('losslessMusic');
  return {
    video: row?.videoConfig ? { name: row.videoName ?? row.videoConfig.name, config: row.videoConfig } : { name: videoFallback.name, config: videoFallback },
    music: row?.musicConfig ? { name: row.musicName ?? row.musicConfig.name, config: row.musicConfig } : { name: musicFallback.name, config: musicFallback },
  };
}

export async function targetFor(db: pg.Pool | pg.ClientBase, workId: string, version: Version = null): Promise<QualityTarget> {
  const { rows: [t] } = await db.query<{ kind: string; config: QualityTarget | null }>(
    `select w.kind,
            coalesce(
              (select config from quality_target where id = coalesce($2::uuid, w.target_id)),
              case when w.kind in ('album', 'track')
                then coalesce(
                  (select q.config from quality_target q
                   join setting s on s.key = 'quality.defaultMusicTargetId' and (s.value #>> '{}') = q.id::text
                   where q.config->>'kind' = 'music' limit 1),
                  (select config from quality_target where config->>'kind' = 'music' order by is_default desc, created_at limit 1)
                )
                else coalesce(
                  (select config from quality_target where is_default and coalesce(config->>'kind', 'video') <> 'music' limit 1),
                  (select config from quality_target where is_default limit 1)
                )
              end
            ) as config
     from work w where w.id = $1`,
    [workId, version],
  );
  if (t?.config) return t.config;
  return t && isMusicKind(t.kind) ? preset('losslessMusic') : preset('balanced1080p');
}

export type WorkInfo = {
  id: string; kind: string; title: string; year: number | null; path: string | null; root_folder_id: string | null; artist: string | null; album?: string | null;
  aliases: { provider: string; value: string }[]; runtime: number | null; original_language: string | null;
  /** Other names the title is released under (TMDB alternative and original titles). */
  alt_titles: string[];
  /** The catalogue's title and year, where an admin typed their own: releases are named after these. */
  catalogue?: { title?: string; year?: number | null } | null;
  release: ReleaseInfo | null;
};
const releasedAs = (w: WorkInfo) => ({ title: w.catalogue?.title ?? w.title, year: w.catalogue && 'year' in w.catalogue ? w.catalogue.year : w.year });
export type ReleaseInfo = { status?: string; release_date?: string; release_dates?: { results?: { release_dates: { type: number; release_date: string }[] }[] } };

/** TMDB's alternative and original titles, as SQL over a source_record payload `s`. */
export const ALT_TITLES_SQL = `array(select t->>'title' from jsonb_array_elements(coalesce(s.payload->'alternative_titles'->'titles', s.payload->'alternative_titles'->'results', '[]')) t)
  || array_remove(array[s.payload->>'original_title', s.payload->>'original_name'], null)`;
/** Every name a library title `w` goes by in release names, the catalogue's own included when an admin typed another. */
export const TITLES_SQL = `array_remove(array[w.title, w.metadata->'customWas'->>'title'], null) || ${ALT_TITLES_SQL}`;

export async function workInfo(db: pg.Pool, workId: string): Promise<WorkInfo | undefined> {
  const { rows: [w] } = await db.query<WorkInfo>(
    `select w.id, w.kind, w.title, w.year, w.path, w.root_folder_id, w.metadata->>'artistName' as artist, w.metadata->>'albumTitle' as album,
            coalesce((select json_agg(json_build_object('provider', provider, 'value', value)) from external_id where work_id = w.id and status = 'current'), '[]') as aliases,
            coalesce((s.payload->>'runtime')::int, (s.payload->'episode_run_time'->>0)::int) as runtime, s.payload->>'original_language' as original_language,
            ${ALT_TITLES_SQL} as alt_titles, w.metadata->'customWas' as catalogue,
            case when w.kind = 'movie' and s.payload is not null then jsonb_build_object('status', s.payload->'status', 'release_date', s.payload->'release_date', 'release_dates', s.payload->'release_dates') end as release
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.id = $1`,
    [workId],
  );
  return w;
}

export type Want = { season?: number; episodes?: number[]; unitIds: string[]; label: string; upgrade?: boolean };

const sxe = (season: number, episode: number) => `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;

/**
 * What a work still needs: missing aired monitored episodes, and files the Quality Target would still upgrade. A season
 * needing every episode becomes one season-pack want; the rest are one want per episode (searchVersion batches them).
 */
export async function wants(db: pg.Pool, w: WorkInfo, version: Version = null, target?: QualityTarget): Promise<Want[]> {
  target ??= await targetFor(db, w.id, version);
  const ctx = { originalLanguage: w.original_language ?? undefined };
  if (isMusicKind(w.kind)) {
    const cur = await currentFile(db, w.id, [], version);
    const lbl = w.artist ? `${w.artist} – ${w.title}` : w.title;
    if (!cur) return [{ unitIds: [], label: lbl }];
    if (upgradesWanted(cur, target, ctx)) return [{ unitIds: [], label: lbl, upgrade: true }];
    return [];
  }
  if (w.kind === 'movie') {
    const cur = await currentFile(db, w.id, [], version);
    if (cur && !upgradesWanted(cur, target, ctx)) return [];
    return [{ unitIds: [], label: w.title, upgrade: Boolean(cur) }];
  }
  const { rows } = await db.query<{ id: string; season: number; episode: number; season_total: number; release_title: string | null; facts: ReturnType<typeof parse> | null; size: string | null; imported_at: Date | null }>(
    `select u.id, (u.numbering->'aired'->>'season')::int as season, (u.numbering->'aired'->>'episode')::int as episode,
            count(*) over (partition by u.numbering->'aired'->>'season')::int as season_total, f.release_title, f.facts, f.size, f.imported_at
     from unit u
     left join lateral (select release_title, facts, size, imported_at from file f where f.work_id = u.work_id and u.id = any (f.unit_ids) and ${sameVersion('f.facts', 2)} order by imported_at desc limit 1) f on true
     where u.work_id = $1 and u.kind = 'episode' and u.monitored and u.status = 'active' and u.air_date <= current_date
     order by 2, 3`,
    [w.id, version],
  );
  const needed = rows.filter((r) => !r.facts || upgradesWanted(
    { release: r.facts, title: r.release_title ?? '', sizeBytes: Number(r.size), firstImportedDaysAgo: r.imported_at ? (Date.now() - r.imported_at.getTime()) / 86_400_000 : undefined }, target!, ctx));
  const out: Want[] = [];
  for (const [season, need] of Map.groupBy(needed, (r) => r.season)) {
    const upgrade = need.some((n) => n.facts);
    if (need.length === need[0]!.season_total && need.length > 1) out.push({ season, unitIds: need.map((m) => m.id), label: `Season ${season}`, upgrade });
    else for (const m of need) out.push({ season, episodes: [m.episode], unitIds: [m.id], label: sxe(season, m.episode), upgrade: Boolean(m.facts) });
  }
  return out;
}

/**
 * When a movie can be found: on disc or streaming (or 90 days after cinemas when no such date is known), in cinemas, or
 * as soon as it's announced, less the days early. Undefined: no date known and not marked released.
 */
export function availableFrom(r: ReleaseInfo | null, mode: Config['indexing']['movieAvailability'], daysEarly: number): Date | undefined {
  if (mode === 'announced') return new Date(0);
  const DAY = 86_400_000;
  const dates = (r?.release_dates?.results ?? []).flatMap((c) => c.release_dates);
  const first = (types: number[]) => {
    const t = dates.filter((d) => types.includes(d.type)).map((d) => Date.parse(d.release_date)).filter(Number.isFinite);
    return t.length ? Math.min(...t) : undefined;
  };
  const cinema = first([1, 2, 3]) ?? (r?.release_date ? Date.parse(r.release_date) : undefined);
  const at = mode === 'inCinemas' ? cinema : first([4, 5, 6]) ?? (cinema !== undefined ? cinema + 90 * DAY : undefined);
  if (at === undefined || !Number.isFinite(at)) return r?.status === 'Released' ? new Date(0) : undefined;
  return new Date(at - daysEarly * DAY);
}

/** Optional aggregator street-date lookup used to enrich movie availability when local TMDB payload lacks digital/Blu-ray dates. */
export const releaseDatesHook: { lookup?: (tmdbId: number) => Promise<MovieReleaseDates | undefined> } = {};

/** Merges normalized aggregator street dates (premiere/theatrical/digital/physical/TV) into a TMDB ReleaseInfo payload. */
export function mergeReleaseDates(
  r: ReleaseInfo | null,
  agg?: Pick<MovieReleaseDates, 'premiere' | 'theatrical' | 'digital' | 'physical' | 'tv'> | null,
): ReleaseInfo | null {
  if (!agg) return r;
  const injected: { type: number; release_date: string }[] = [];
  if (agg.premiere) injected.push({ type: 1, release_date: agg.premiere });
  if (agg.theatrical) injected.push({ type: 3, release_date: agg.theatrical });
  if (agg.digital) injected.push({ type: 4, release_date: agg.digital });
  if (agg.physical) injected.push({ type: 5, release_date: agg.physical });
  if (agg.tv) injected.push({ type: 6, release_date: agg.tv });
  if (!injected.length) return r;
  const existing = r?.release_dates?.results ?? [];
  return {
    ...(r ?? {}),
    release_dates: { results: [...existing, { release_dates: injected }] },
  };
}

export async function movieAvailable(db: pg.Pool, w: WorkInfo) {
  if (w.kind !== 'movie' || !w.release) return true; // no TMDB record: nothing to go on, so search
  const { movieAvailability, availabilityDaysEarly } = await getConfig(db, 'indexing');
  let release: ReleaseInfo | null = w.release;
  const existingDates = (release.release_dates?.results ?? []).flatMap((c) => c.release_dates);
  const hasHomeDate = existingDates.some((d) => d.type === 4 || d.type === 5 || d.type === 6);
  if (!hasHomeDate && movieAvailability === 'released' && releaseDatesHook.lookup) {
    const tmdbId = Number(w.aliases.find((a) => a.provider === 'tmdb')?.value);
    if (Number.isInteger(tmdbId) && tmdbId > 0) {
      const aggDates = await cachedJson(
        db,
        `/releases/dates/${tmdbId}`,
        { region: 'US' },
        async () => (await releaseDatesHook.lookup?.(tmdbId)) ?? null,
        'releases',
      ).catch(() => null);
      release = mergeReleaseDates(release, aggDates);
    }
  }
  const at = availableFrom(release, movieAvailability, availabilityDaysEarly);
  return Boolean(at && at.getTime() <= Date.now());
}

// ---------- Search ----------
async function searchIndexers(db: pg.Pool, w: WorkInfo, want: Want, mode: SearchMode, f?: Fetch, text?: string, sceneRules: SceneMappingRule[] = []): Promise<IndexerRelease[]> {
  const rows = await activeIndexers(db, mode);
  const alias = (p: string) => w.aliases.find((a) => a.provider === p)?.value;
  // Translate canonical TV season/episode into scene search coordinates when XEM/manual mappings exist.
  let querySeason = want.season;
  let queryEpisode = want.episodes?.[0];
  if (w.kind === 'series' && sceneRules.length && want.season !== undefined) {
    if (want.episodes?.length === 1) {
      const mapped = canonicalToScene(sceneRules, want.season, want.episodes[0]!);
      if (mapped) {
        querySeason = mapped.sceneSeason;
        queryEpisode = mapped.sceneEpisode;
      } else {
        querySeason = undefined;
        queryEpisode = undefined;
      }
    } else {
      // Season or multi-episode wants on mapped series may span multiple scene seasons; search by title/ID and filter via matches().
      querySeason = undefined;
      queryEpisode = undefined;
    }
  }
  const out: IndexerRelease[] = [];
  await Promise.all(rows.map(async (row) => {
    const budget = await reserveIndexerSlot(db, row.id, indexerOptions(row), 'api');
    if (!budget.allowed) return;
    const idx = indexerFor(row, f);
    const hadCachedCaps = Boolean(row.caps && row.caps_fetched_at && (Date.now() - new Date(row.caps_fetched_at).getTime() < CAPS_TTL_MS));
    const t0 = Date.now();
    try {
      const liveCaps = idx instanceof NewznabIndexer ? await idx.caps(false) : null;
      const categories = resolveIndexerCategories(row, text ? null : w.kind, liveCaps);
      const q = text ? { type: 'search' as const, q: text, limit: 100, ...(categories ? { categories } : {}) }
        : w.kind === 'album'
        ? { type: 'music' as const, q: `${w.artist ?? ''} ${w.title}`.trim(), artist: w.artist ?? undefined, album: w.title, limit: 100, ...(categories ? { categories } : {}) }
        : w.kind === 'track'
        ? { type: 'music' as const, q: `${w.artist ?? ''} ${w.title}`.trim(), artist: w.artist ?? undefined, limit: 100, ...(categories ? { categories } : {}) }
        : w.kind === 'movie'
        ? { type: 'movie' as const, q: [releasedAs(w).title, releasedAs(w).year].filter(Boolean).join(' '), imdbId: alias('imdb'), tmdbId: Number(alias('tmdb')) || undefined, limit: 100, ...(categories ? { categories } : {}) }
        : { type: 'tvsearch' as const, q: releasedAs(w).title, tvdbId: Number(alias('tvdb')) || undefined, tmdbId: Number(alias('tmdb')) || undefined, imdbId: alias('imdb'), season: querySeason, episode: queryEpisode, limit: 100, ...(categories ? { categories } : {}) };
      const found = await idx.search(q);
      for (const r of found) r.indexerId = row.id;
      out.push(...found);
      if (!hadCachedCaps && liveCaps) {
        await db.query(`update indexer set caps = $2::jsonb, caps_fetched_at = now() where id = $1`, [row.id, JSON.stringify(liveCaps)]).catch(() => undefined);
      }
      const lat = idx.lastLatencyMs ?? Math.max(1, Date.now() - t0);
      await recordIndexerOutcome(db, row.id, { ok: true, latencyMs: lat }).catch(() => undefined);
      await resolve(db, `indexer:${row.id}`);
    } catch (err) {
      const msg = (err as Error).message;
      const errorKind = err instanceof IndexerError ? err.kind : undefined;
      const retryAfterSeconds = err instanceof IndexerError ? err.retryAfterSeconds : undefined;
      const outcome = await recordIndexerOutcome(db, row.id, {
        ok: false,
        latencyMs: Date.now() - t0,
        error: msg,
        errorKind,
        retryAfterSeconds,
      }).catch(() => ({ failures: 1, cooldownUntil: null }));
      if (errorKind !== 'param') {
        await raise(db, { kind: 'indexer-failing', title: `${row.name} isn’t answering`, cause: err, detail: `${explainFailure(err, row.implementation, row.name)} MUSE will try it again later (${outcome.failures} failures in a row).`, actions: [{ label: 'Try now', action: 'indexer-retry', payload: { id: row.id } }, { label: 'Dismiss', action: 'dismiss' }], dedupeKey: `indexer:${row.id}` });
      }
    }
  }));
  return out;
}

const MUSIC_PAREN_DEC = /^\s*(?:\d{4}|@\S+|(?:\d+\s+tracks?.*)|(?:(?:web|cd|vinyl|lp|ep|single|album|flac|mp3|alac|aac|ogg|opus|wav|ape|dsd|dsf|lossless|hi-?res|remaster(?:ed)?|deluxe|explicit|clean|edition|version|bonus|24\s*-?\s*bit|16\s*-?\s*bit|320\s*k(?:bps)?|v0|v2|cbr|vbr|\d+(?:\.\d+)?\s*khz|\d{2}\s*[-/]\s*\d{2,3})[\s·,/+_-]*)+)\s*$/i;
const MUSIC_FORMAT_TOKEN = /^(?:flac|mp3|alac|aac|ogg|opus|wav|ape|wv|dsd|dsf|m4a|web|web-?dl|web-?rip|cd|cd-?rip|cd-?flac|vinyl|lp|ep|single|lossless|hi-?res|cbr|vbr|v0|v2|320|320k|320kbps|256k|256kbps|192k|192kbps|16bit|24bit|16-?bit|24-?bit|24-?96|24-?48|24-?44|24-?192|44\.?1khz|48khz|96khz|192khz|khz|explicit|clean|remaster(?:ed)?|deluxe|(?:19|20)\d{2})$/i;
const TRACK_NUM_PREFIX = /^(?:(?:\d{1,2}[-.]|[a-d])\s*)?\d{1,3}(?:\s*[-.)]\s*|\s+)/i;
const TRACK_NUM_ONLY = /^(?:disc\s*\d+|cd\s*\d+|(?:[a-d]|\d{1,2}[-.])?\d{1,3})$/i;

const isMusicFormatWord = (w: string) =>
  MUSIC_FORMAT_TOKEN.test(w) || (/^[a-z0-9]+-[a-z0-9]+$/i.test(w) && MUSIC_FORMAT_TOKEN.test(w.split('-')[0]!));

function stripMusicDecorations(raw: string): string {
  let s = raw.replace(AUDIO, '').trim();
  s = s.replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ');
  s = s.replace(/\(([^)]*)\)/g, (m, inner: string) => (MUSIC_PAREN_DEC.test(inner) ? ' ' : m));
  s = s.replace(/\s+/g, ' ').trim();
  if (!s.includes(' ') && s.includes('.')) {
    s = s.replace(/-[a-z0-9]+$/i, '').replace(/\./g, ' ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

function stripTrailingFormatTokens(s: string): string {
  const words = s.split(/\s+/).filter(Boolean);
  while (words.length > 1 && isMusicFormatWord(words.at(-1)!)) words.pop();
  return words.join(' ').trim();
}

const stripTrackNumber = (s: string) => s.replace(TRACK_NUM_PREFIX, '').trim();

/** Exact recording/album title comparison after stripping release decorations (never substring matching). */
export function matchesMusicRelease(raw: string, title: string, artist?: string | null, kind: 'album' | 'track' = 'track'): boolean {
  const wantTitle = norm(title);
  if (!wantTitle) return false;
  const wantArtist = artist ? norm(artist) : '';
  const cleaned = stripMusicDecorations(raw);
  if (!cleaned) return false;

  const parts = cleaned.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  while (parts.length > 1 && parts.at(-1)!.split(/\s+/).every(isMusicFormatWord)) parts.pop();

  const matchesTitleText = (candidate: string) => {
    if (norm(stripTrailingFormatTokens(candidate)) === wantTitle) return true;
    if (kind === 'track' && norm(stripTrailingFormatTokens(stripTrackNumber(candidate))) === wantTitle) return true;
    return false;
  };

  if (wantArtist) {
    if (parts.length >= 2) {
      const artistIdx = parts.findIndex((p) => norm(p) === wantArtist || norm(stripTrackNumber(p)) === wantArtist);
      if (artistIdx >= 0) {
        const rest = parts.filter((_, i) => i !== artistIdx);
        if (matchesTitleText(rest.join(' - '))) return true;
        if (kind === 'track' && rest.length >= 2 && matchesTitleText(rest.at(-1)!)) return true;
        return false;
      }
    }
    const whole = norm(stripTrailingFormatTokens(cleaned));
    if (whole.startsWith(`${wantArtist} `)) {
      const afterArtist = whole.slice(wantArtist.length).trim();
      if (afterArtist === wantTitle) return true;
      if (kind === 'track' && norm(stripTrackNumber(afterArtist)) === wantTitle) return true;
    }
    return false;
  }

  if (matchesTitleText(parts.join(' - '))) return true;
  if (parts.length >= 2 && matchesTitleText(parts.at(-1)!)) return true;
  return false;
}

/** Verifies whether an audio filename in a download belongs to a standalone track work. */
function matchesTrackFile(filePath: string, w: Pick<WorkInfo, 'title' | 'artist' | 'album'>): boolean {
  const stem = basename(filePath, extname(filePath));
  if (matchesMusicRelease(stem, w.title, w.artist, 'track')) return true;
  const wantTitle = norm(w.title);
  if (!wantTitle) return false;
  const cleaned = stripMusicDecorations(stem);
  if (!cleaned) return false;
  const parts = cleaned.split(/\s+[-–—]\s+/).map((p) => p.trim()).filter(Boolean);
  while (parts.length > 1 && parts.at(-1)!.split(/\s+/).every(isMusicFormatWord)) parts.pop();
  const isTitle = (s: string) =>
    norm(stripTrailingFormatTokens(s)) === wantTitle
    || norm(stripTrailingFormatTokens(stripTrackNumber(s))) === wantTitle;
  if (isTitle(parts.join(' - '))) return true;
  if (parts.length >= 2) {
    const leading = parts.slice(0, -1);
    const wantAlbum = w.album ? norm(w.album) : '';
    const wantArtist = w.artist ? norm(w.artist) : '';
    const leadingAllowed = leading.every((p) =>
      TRACK_NUM_ONLY.test(p)
      || (wantArtist && (norm(p) === wantArtist || norm(stripTrackNumber(p)) === wantArtist))
      || (wantAlbum && (norm(p) === wantAlbum || norm(stripTrackNumber(p)) === wantAlbum)),
    );
    if (leadingAllowed && isTitle(parts.at(-1)!)) return true;
  }
  return false;
}

/** Only releases that are really this title (and this season/episode, translating XEM scene numbering when configured). */
function matches(
  w: WorkInfo,
  want: Want,
  rel: ReturnType<typeof parse>,
  raw: string,
  sceneRules: SceneMappingRule[] = [],
  allowSingleEpisodesInSeason = false,
): boolean {
  // Music releases are "Artist - Album/Song (Year) [Format]": compare title after stripping release decorations.
  if (isMusicKind(w.kind)) return matchesMusicRelease(raw, w.title, w.artist, w.kind as 'album' | 'track');
  const { title, year } = releasedAs(w);
  if (![title, w.title, ...(w.alt_titles ?? [])].some((t) => norm(t) === norm(rel.title))) return false;
  if (w.kind === 'movie') return !rel.season && !rel.episodes && (!rel.year || !year || Math.abs(rel.year - year) <= 1);
  if (want.season !== undefined) {
    // Translate scene season/episode or absolute numbers to canonical numbering when XEM/manual mappings exist.
    // Once a rule translates an episode, never fall back to raw numbers if the translated pair disagrees with the want.
    if (sceneRules.length) {
      if (rel.season !== undefined && rel.episodes?.length) {
        let anyTranslated = false;
        const pairs = rel.episodes.map((ep) => {
          const m = sceneToCanonical(sceneRules, { season: rel.season, episode: ep });
          if (m) { anyTranslated = true; return { season: m.season, episode: m.episode }; }
          return { season: rel.season!, episode: ep };
        });
        if (anyTranslated) {
          if (want.episodes) {
            return want.episodes.every((e) => pairs.some((p) => p.season === want.season && p.episode === e));
          }
          if (allowSingleEpisodesInSeason) {
            return pairs.some((p) => p.season === want.season);
          }
          // Season-pack want requires full season coverage, never a single translated episode.
          const inSeason = new Set(pairs.filter((p) => p.season === want.season).map((p) => p.episode));
          return rel.seasonPack ? inSeason.size > 0 : (want.unitIds.length > 0 && inSeason.size >= want.unitIds.length);
        }
      } else if (rel.absoluteEpisodes?.length) {
        const mapped = rel.absoluteEpisodes
          .map((a) => sceneToCanonical(sceneRules, { absolute: a }))
          .filter((x): x is NonNullable<typeof x> => Boolean(x));
        if (mapped.length > 0) {
          if (want.episodes) {
            return want.episodes.every((e) => mapped.some((m) => m.season === want.season && m.episode === e));
          }
          if (allowSingleEpisodesInSeason) {
            return mapped.some((m) => m.season === want.season);
          }
          const inSeason = new Set(mapped.filter((m) => m.season === want.season).map((m) => m.episode));
          return want.unitIds.length > 0 && inSeason.size >= want.unitIds.length;
        }
      }
    }
    const seasons = rel.seasons ?? (rel.season !== undefined ? [rel.season] : []);
    if (!seasons.includes(want.season)) return false;
    if (want.episodes) return rel.seasonPack || want.episodes.every((e) => rel.episodes?.includes(e));
    return allowSingleEpisodesInSeason ? true : rel.seasonPack;
  }
  return true;
}

export type DecisionAlternate = {
  indexer: string;
  indexerId?: string;
  downloadUrl: string;
  guid: string;
  seeders?: number;
};

export type Decision = Ranked & {
  release: IndexerRelease;
  blocklisted?: boolean;
  blocklistReason?: string;
  alternates?: DecisionAlternate[];
};

export type BlocklistMatcher = {
  titles: Map<string, string>;
  guids: Map<string, string>;
  hashes: Map<string, string>;
  normTitles: Map<string, string>;
};

export async function addToBlocklist(
  db: pg.Pool,
  entry: {
    workId: string | null;
    title: string;
    guid?: string | null;
    infoHash?: string | null;
    indexerId?: string | null;
    indexerName?: string | null;
    protocol?: string | null;
    sizeBytes?: number | null;
    qualityLabel?: string | null;
    reasonCode?: string | null;
    reason: string;
  },
): Promise<void> {
  const normKey = normTitle(entry.title) || null;
  await db.query(
    `insert into blocklist (work_id, title, guid, info_hash, indexer_id, indexer_name, protocol, size_bytes, quality_label, reason_code, normalized_title, reason)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      entry.workId,
      entry.title,
      entry.guid ?? null,
      entry.infoHash ? entry.infoHash.toLowerCase() : null,
      entry.indexerId ?? null,
      entry.indexerName ?? null,
      entry.protocol ?? null,
      entry.sizeBytes && Number.isFinite(entry.sizeBytes) ? Math.round(entry.sizeBytes) : null,
      entry.qualityLabel ?? null,
      entry.reasonCode ?? null,
      normKey,
      entry.reason,
    ],
  );
}

export async function loadWorkBlocklist(db: pg.Pool, workId: string): Promise<BlocklistMatcher> {
  const { rows } = await db.query<{
    title: string;
    guid: string | null;
    info_hash: string | null;
    normalized_title: string | null;
    reason: string;
  }>(
    `select title, guid, info_hash, normalized_title, reason from blocklist where work_id = $1`,
    [workId],
  );
  const matcher: BlocklistMatcher = {
    titles: new Map(),
    guids: new Map(),
    hashes: new Map(),
    normTitles: new Map(),
  };
  for (const r of rows) {
    matcher.titles.set(r.title, r.reason);
    if (r.guid) matcher.guids.set(r.guid, r.reason);
    if (r.info_hash) matcher.hashes.set(r.info_hash.toLowerCase(), r.reason);
    const nk = r.normalized_title || normTitle(r.title);
    if (nk) matcher.normTitles.set(nk, r.reason);
  }
  return matcher;
}

export function matchBlocklistReason(matcher: BlocklistMatcher, r: Pick<IndexerRelease, 'title' | 'guid' | 'infoHash'>): string | null {
  if (matcher.titles.has(r.title)) return matcher.titles.get(r.title)!;
  if (r.guid && matcher.guids.has(r.guid)) return matcher.guids.get(r.guid)!;
  if (r.infoHash && matcher.hashes.has(r.infoHash.toLowerCase())) return matcher.hashes.get(r.infoHash.toLowerCase())!;
  const nk = normTitle(r.title);
  if (nk && matcher.normTitles.has(nk)) return matcher.normTitles.get(nk)!;
  return null;
}

export async function isReleaseBlocklisted(db: pg.Pool, workId: string, r: Pick<IndexerRelease, 'title' | 'guid' | 'infoHash'>): Promise<string | null> {
  const matcher = await loadWorkBlocklist(db, workId);
  return matchBlocklistReason(matcher, r);
}

export async function rankRawReleases(
  db: pg.Pool,
  w: WorkInfo,
  wnt: Want,
  target: QualityTarget,
  raw: IndexerRelease[],
  opts: {
    workId?: string;
    version?: Version;
    sceneRules?: SceneMappingRule[];
    anyTitle?: boolean;
    allowSingleEpisodesInSeason?: boolean;
    includeBlocklisted?: boolean;
  } = {},
): Promise<Decision[]> {
  const needsSoulseekAge = Boolean(target.delay && (!target.delay.protocol || target.delay.protocol === 'soulseek'));
  const firstSeen = needsSoulseekAge ? await persistedFirstSeen(db, raw) : undefined;
  const blockMatcher = opts.workId ? await loadWorkBlocklist(db, opts.workId) : null;
  const candidates: (Candidate & { r: IndexerRelease; blocklistReason: string | null })[] = [];
  for (const r of raw) {
    const blocklistReason = blockMatcher ? matchBlocklistReason(blockMatcher, r) : null;
    if (blocklistReason && !opts.includeBlocklisted) continue;
    const release = parse(r.title);
    // A search in your own words shows everything it finds; you pick which episodes a release covers.
    if (!opts.anyTitle && !matches(w, wnt, release, r.title, opts.sceneRules ?? [], Boolean(opts.allowSingleEpisodesInSeason))) continue;
    const seenAt = firstSeen?.get(firstSeenKey(r));
    const effectiveRelease = seenAt && !r.publishedAt ? { ...r, publishedAt: seenAt } : r;
    candidates.push({ ...candidateOf(effectiveRelease, seenAt), r: effectiveRelease, blocklistReason });
  }
  const episodes = wnt.unitIds.length || 1;
  const current = opts.workId ? await currentFile(db, opts.workId, wnt.unitIds, opts.version ?? null) : undefined;
  const ctx = { runtimeMinutes: w.runtime ? w.runtime * episodes : undefined, episodes, originalLanguage: w.original_language ?? undefined, current, ...(await engineOptions(db)) };
  const ranked: Decision[] = rank(candidates, target, ctx).map((d) => {
    const wrapped = d.candidate as (typeof candidates)[number];
    const release = wrapped.r;
    if (wrapped.blocklistReason) {
      return {
        ...d,
        accepted: false,
        blocklisted: true,
        blocklistReason: wrapped.blocklistReason,
        verdict: `Blocklisted: ${wrapped.blocklistReason}`,
        rejections: [`Blocklisted (${wrapped.blocklistReason})`, ...d.rejections],
        release,
      };
    }
    if (release.passwordProtected) {
      return {
        ...d,
        accepted: false,
        verdict: 'Rejected: password-protected archive',
        rejections: ['Password-protected Usenet archive', ...d.rejections],
        release,
      };
    }
    return { ...d, release };
  });

  // Re-sort so accepted releases always precede rejected (passwordProtected / blocklisted) copies
  // before post-score deduplication and Smart Release Delay checks.
  ranked.sort((a, b) => Number(b.accepted) - Number(a.accepted));

  // Post-score deduplication: rank ALL indexers first so we always keep the highest-scored / best-seeded copy,
  // while retaining duplicate copies from other indexers as `alternates`.
  const deduped: Decision[] = [];
  const byKey = new Map<string, Decision>();
  for (const d of ranked) {
    const key = d.release.infoHash?.toLowerCase() || normTitle(d.release.title) || d.release.title.toLowerCase();
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, d);
      deduped.push(d);
    } else {
      const alt: DecisionAlternate = {
        indexer: d.release.indexer,
        ...(d.release.indexerId ? { indexerId: d.release.indexerId } : {}),
        downloadUrl: d.release.downloadUrl,
        guid: d.release.guid,
        ...(d.release.seeders !== undefined ? { seeders: d.release.seeders } : {}),
      };
      existing.alternates = existing.alternates ? [...existing.alternates, alt] : [alt];
    }
  }
  return deduped;
}

/** Searches every indexer for one want and ranks what comes back against the work's Quality Target. */
export async function findReleases(db: pg.Pool, workId: string, want?: Want, f?: Fetch, version: Version = null, mode: SearchMode = 'interactive',
  opts: { raw?: IndexerRelease[]; text?: string; anyTitle?: boolean } = {}): Promise<{ work: WorkInfo; want: Want; decisions: Decision[]; target: QualityTarget }> {
  const w = await workInfo(db, workId);
  if (!w) throw Object.assign(new Error('Title not found'), { statusCode: 404 });
  if (version && (isMusicKind(w.kind) || w.kind === 'artist')) {
    throw Object.assign(new Error('Extra versions are not supported for music'), { statusCode: 400 });
  }
  const ws = want ? [want] : await wants(db, w, version);
  const target = await targetFor(db, workId, version);
  const wnt = ws[0] ?? { unitIds: [], label: w.title };
  const sceneRules = w.kind === 'series' ? await getSceneMappings(db, workId).catch(() => []) : [];
  const raw = opts.raw ?? await searchIndexers(db, w, wnt, mode, f, opts.text, sceneRules);
  const decisions = await rankRawReleases(db, w, wnt, target, raw, {
    workId,
    version,
    sceneRules,
    anyTitle: opts.anyTitle,
    allowSingleEpisodesInSeason: mode === 'interactive',
    includeBlocklisted: mode === 'interactive',
  });
  return { work: w, want: wnt, decisions, target };
}

/** Interactive preview search for a movie, TV show, music album, or song that may not be in the library yet. */
export async function findPreviewReleases(
  db: pg.Pool,
  input: {
    type: 'movie' | 'tv' | 'album' | 'track';
    tmdbId?: number;
    mbid?: string;
    artist?: string;
    title?: string;
    year?: number;
    imdbId?: string;
    tvdbId?: number;
    season?: number;
    episode?: number;
    text?: string;
  },
  f?: Fetch,
): Promise<{ workId: string | null; unitIds: string[]; decisions: Decision[]; target: QualityTarget }> {
  if (input.type === 'album' || input.type === 'track') {
    const mbid = input.mbid?.trim().toLowerCase();
    if (mbid) {
      const ns = input.type === 'album' ? 'release_group' : 'recording';
      const { rows: [existing] } = await db.query<{ work_id: string }>(
        `select work_id from external_id where provider = 'musicbrainz' and namespace = $1 and lower(value) = $2 and status = 'current' and work_id is not null limit 1`,
        [ns, mbid],
      );
      if (existing) {
        const want: Want = { unitIds: [], label: input.title?.trim() || '' };
        const res = await findReleases(db, existing.work_id, want, f, null, 'interactive', input.text ? { text: input.text, anyTitle: true } : {});
        return { workId: existing.work_id, unitIds: [], decisions: res.decisions, target: res.target };
      }
    }
    const resolvedTitle = (input.title?.trim() || '').trim();
    if (!resolvedTitle && !input.text?.trim()) {
      throw Object.assign(new Error('Title is required to search releases for an unadded item'), { statusCode: 400 });
    }
    const synthetic: WorkInfo = {
      id: '',
      kind: input.type,
      title: resolvedTitle || input.text!.trim(),
      year: input.year ?? null,
      path: null,
      root_folder_id: null,
      artist: input.artist?.trim() || null,
      aliases: mbid ? [{ provider: 'musicbrainz', value: mbid }] : [],
      runtime: null,
      original_language: null,
      alt_titles: [],
      release: null,
    };
    const wnt: Want = { unitIds: [], label: synthetic.title };
    const target = (await defaultQualityTargets(db)).music.config;
    const raw = await searchIndexers(db, synthetic, wnt, 'interactive', f, input.text?.trim() || undefined, []);
    const decisions = await rankRawReleases(db, synthetic, wnt, target, raw, {
      anyTitle: Boolean(input.text?.trim()),
    });
    return { workId: null, unitIds: [], decisions, target };
  }

  if (!input.tmdbId || !Number.isInteger(input.tmdbId) || input.tmdbId < 1) {
    throw Object.assign(new Error('tmdbId is required for movie and TV release searches'), { statusCode: 400 });
  }
  const namespaces = input.type === 'tv' ? ['tv', 'series'] : ['movie'];
  const { rows: [existing] } = await db.query<{ work_id: string }>(
    `select work_id from external_id where provider = 'tmdb' and namespace = any ($1::text[]) and value = $2 and status = 'current' and work_id is not null limit 1`,
    [namespaces, String(input.tmdbId)],
  );
  if (existing) {
    const unitIds = input.season !== undefined
      ? await unitsFor(db, existing.work_id, input.season, input.episode !== undefined ? [input.episode] : undefined)
      : [];
    const want: Want = input.season !== undefined
      ? { season: input.season, episodes: input.episode !== undefined ? [input.episode] : undefined, unitIds, label: '' }
      : { unitIds: [], label: '' };
    const res = await findReleases(db, existing.work_id, want, f, null, 'interactive', input.text ? { text: input.text, anyTitle: true } : {});
    return { workId: existing.work_id, unitIds, decisions: res.decisions, target: res.target };
  }

  type CachedMeta = {
    title: string | null;
    year: number | null;
    runtime: number | null;
    original_language: string | null;
    alt_titles: string[];
    imdb_id: string | null;
    tvdb_id: string | null;
  };
  const { rows: [sourceHit] } = await db.query<CachedMeta>(
    `select coalesce(nullif(s.payload->>'title', ''), nullif(s.payload->>'name', '')) as title,
            case when left(coalesce(nullif(s.payload->>'release_date', ''), nullif(s.payload->>'first_air_date', ''), ''), 4) ~ '^\\d{4}$'
                 then left(coalesce(nullif(s.payload->>'release_date', ''), nullif(s.payload->>'first_air_date', '')), 4)::int end as year,
            coalesce(
              case when coalesce(s.payload->>'runtime', '') ~ '^\\d+$' then (s.payload->>'runtime')::int end,
              case when coalesce(s.payload->'episode_run_time'->>0, '') ~ '^\\d+$' then (s.payload->'episode_run_time'->>0)::int end
            ) as runtime,
            nullif(s.payload->>'original_language', '') as original_language,
            ${ALT_TITLES_SQL} as alt_titles,
            coalesce(nullif(s.payload->>'imdb_id', ''), nullif(s.payload->'external_ids'->>'imdb_id', ''), nullif(s.payload->'muse'->'ids'->>'imdb', '')) as imdb_id,
            coalesce(nullif(s.payload->'external_ids'->>'tvdb_id', ''), nullif(s.payload->'muse'->'ids'->>'tvdb', '')) as tvdb_id
     from source_record s
     where s.provider = 'tmdb' and s.namespace = any ($1::text[]) and s.value = $2
     limit 1`,
    [namespaces, String(input.tmdbId)],
  );
  // Unadded titles are cached in api_cache (`title:/tv/<id>?...`) rather than source_record.
  const cached = sourceHit ?? (await db.query<CachedMeta>(
    `select coalesce(nullif(s.body->>'title', ''), nullif(s.body->>'name', '')) as title,
            case when left(coalesce(nullif(s.body->>'release_date', ''), nullif(s.body->>'first_air_date', ''), ''), 4) ~ '^\\d{4}$'
                 then left(coalesce(nullif(s.body->>'release_date', ''), nullif(s.body->>'first_air_date', '')), 4)::int end as year,
            coalesce(
              case when coalesce(s.body->>'runtime', '') ~ '^\\d+$' then (s.body->>'runtime')::int end,
              case when coalesce(s.body->'episode_run_time'->>0, '') ~ '^\\d+$' then (s.body->'episode_run_time'->>0)::int end
            ) as runtime,
            nullif(s.body->>'original_language', '') as original_language,
            array(select t->>'title' from jsonb_array_elements(coalesce(s.body->'alternative_titles'->'titles', s.body->'alternative_titles'->'results', '[]')) t)
              || array_remove(array[s.body->>'original_title', s.body->>'original_name'], null) as alt_titles,
            coalesce(nullif(s.body->>'imdb_id', ''), nullif(s.body->'external_ids'->>'imdb_id', ''), nullif(s.body->'muse'->'ids'->>'imdb', '')) as imdb_id,
            coalesce(nullif(s.body->'external_ids'->>'tvdb_id', ''), nullif(s.body->'muse'->'ids'->>'tvdb', '')) as tvdb_id
     from api_cache s
     where s.key like $1
     order by s.fetched_at desc
     limit 1`,
    [`title:/${input.type}/${input.tmdbId}?%`],
  )).rows[0];

  const resolvedTitle = (input.title?.trim() || cached?.title || '').trim();
  if (!resolvedTitle && !input.text?.trim()) {
    throw Object.assign(new Error('Title is required to search releases for an unadded item'), { statusCode: 400 });
  }
  const aliases: { provider: string; value: string }[] = [{ provider: 'tmdb', value: String(input.tmdbId) }];
  const imdb = input.imdbId?.trim() || cached?.imdb_id || undefined;
  const tvdb = input.tvdbId || (cached?.tvdb_id ? Number(cached.tvdb_id) : undefined);
  if (imdb) aliases.push({ provider: 'imdb', value: imdb });
  if (tvdb && Number.isFinite(tvdb)) aliases.push({ provider: 'tvdb', value: String(tvdb) });

  const synthetic: WorkInfo = {
    id: '',
    kind: input.type === 'movie' ? 'movie' : 'series',
    title: resolvedTitle || input.text!.trim(),
    year: input.year ?? cached?.year ?? null,
    path: null,
    root_folder_id: null,
    artist: null,
    aliases,
    runtime: cached?.runtime ?? null,
    original_language: cached?.original_language ?? null,
    alt_titles: (cached?.alt_titles ?? []).filter(Boolean),
    release: null,
  };
  const wnt: Want = input.season !== undefined
    ? { season: input.season, episodes: input.episode !== undefined ? [input.episode] : undefined, unitIds: [], label: synthetic.title }
    : { unitIds: [], label: synthetic.title };
  const target = (await defaultQualityTargets(db)).video.config;
  const raw = await searchIndexers(db, synthetic, wnt, 'interactive', f, input.text?.trim() || undefined, []);
  const decisions = await rankRawReleases(db, synthetic, wnt, target, raw, {
    anyTitle: Boolean(input.text?.trim()),
    allowSingleEpisodesInSeason: true,
  });
  return { workId: null, unitIds: [], decisions, target };
}

const firstSeenKey = (r: Pick<IndexerRelease, 'guid' | 'title'>) =>
  `slskd:first-seen:${createHash('sha256').update(r.guid || r.title.toLowerCase()).digest('hex').slice(0, 32)}`;

/** Persists and returns first-seen timestamps for timestamp-less Soulseek releases so quality delays are honored. */
async function persistedFirstSeen(db: pg.Pool, releases: IndexerRelease[]): Promise<Map<string, Date>> {
  const timeless = releases.filter((r) => !r.publishedAt && r.protocol === 'soulseek');
  const map = new Map<string, Date>();
  if (!timeless.length) return map;
  const keys = [...new Set(timeless.map(firstSeenKey))];
  const nowIso = new Date().toISOString();
  await db.query(
    `insert into api_cache (key, body, fetched_at)
     select k, jsonb_build_object('firstSeen', $2::text), now()
     from unnest($1::text[]) as t(k)
     on conflict (key) do nothing`,
    [keys, nowIso],
  );
  const { rows } = await db.query<{ key: string; first_seen: string | null; fetched_at: Date }>(
    `select key, body->>'firstSeen' as first_seen, fetched_at from api_cache where key = any ($1::text[])`,
    [keys],
  );
  for (const row of rows) {
    const dt = row.first_seen ? new Date(row.first_seen) : row.fetched_at;
    if (Number.isFinite(dt.getTime())) map.set(row.key, dt);
  }
  return map;
}

const candidateOf = (r: IndexerRelease, firstSeenAt?: Date): Candidate => {
  const effectivePublished = r.publishedAt ?? firstSeenAt;
  return {
    release: parse(r.title), title: r.title, sizeBytes: r.sizeBytes, indexer: r.indexer, protocol: r.protocol, seeders: r.seeders,
    ageMinutes: effectivePublished ? Math.max(0, (Date.now() - new Date(effectivePublished).getTime()) / 60000) : undefined, flags: r.flags as IndexerFlag[] | undefined,
  };
};

/** Builds a consistent CurrentFile from a DB file row, passing probed musicFormat authoritatively instead of mutating title. */
export function currentFileFromRow(row: {
  path: string;
  releaseTitle?: string | null;
  facts?: (Partial<ReturnType<typeof parse>> & { mediaInfo?: { musicFormat?: string } }) | null;
  size?: string | number | null;
  firstImportedAt?: Date | string | null;
  isMusic?: boolean;
}): CurrentFile {
  const title = row.releaseTitle || basename(row.path);
  const parsed = parse(title);
  const facts = row.facts ?? {};
  const probedMusic = row.isMusic ? (facts.mediaInfo?.musicFormat as MusicFormat | undefined) : undefined;
  const firstMs = row.firstImportedAt ? new Date(row.firstImportedAt).getTime() : NaN;
  return {
    release: {
      ...parsed,
      ...facts,
      hdr: facts.hdr ?? parsed.hdr,
      audioCodecs: facts.audioCodecs ?? parsed.audioCodecs,
      languages: facts.languages ?? parsed.languages,
    },
    title,
    sizeBytes: row.size !== undefined && row.size !== null ? Number(row.size) || undefined : undefined,
    firstImportedDaysAgo: Number.isFinite(firstMs) ? (Date.now() - firstMs) / 86_400_000 : undefined,
    ...(probedMusic ? { musicFormat: probedMusic } : {}),
  };
}

async function currentFile(db: pg.Pool, workId: string, unitIds: string[], version: Version = null) {
  const { rows: [f] } = await db.query<{ kind: string; release_title: string | null; path: string; facts: Partial<ReturnType<typeof parse>> & { mediaInfo?: { musicFormat?: string } }; size: string; first: Date }>(
    // The upgrade window runs from the first file for these episodes (or the movie), not the series' oldest file.
    `select w.kind, f.release_title, f.path, f.facts, f.size,
            (select min(imported_at) from file where work_id = $1 and extra is null and ($2::uuid[] = '{}' or unit_ids && $2::uuid[]) and ${sameVersion('facts', 3)}) as first
     from file f join work w on w.id = f.work_id
     where f.work_id = $1 and f.extra is null and ($2::uuid[] = '{}' or f.unit_ids && $2::uuid[]) and ${sameVersion('f.facts', 3)} order by f.imported_at desc limit 1`,
    [workId, unitIds, version],
  );
  if (!f) return undefined;
  return currentFileFromRow({
    path: f.path,
    releaseTitle: f.release_title,
    facts: f.facts,
    size: f.size,
    firstImportedAt: f.first,
    isMusic: isMusicKind(f.kind),
  });
}

/** Install-wide settings the decision engine applies to every search. */
export async function engineOptions(db: pg.Pool) {
  const [media, indexing, { rows: idx }] = await Promise.all([getConfig(db, 'media'), getConfig(db, 'indexing'), db.query<IntegrationRow>(`select name, options from indexer`)]);
  const minimumSeeders = Object.fromEntries(idx.map((r) => [r.name, indexerOptions(r).minimumSeeders]));
  return { propers: media.propers, limits: { minimumAgeMinutes: indexing.minimumAgeMinutes, retentionDays: indexing.retentionDays, maximumSizeMb: indexing.maximumSizeMb, minimumSeeders } };
}

/** A release whose real size (from its .torrent, NZB or download client) breaks the limits its indexer size passed. */
export class TooLargeError extends Error {
  statusCode = 422;
}

const lowerFirstChar = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const mbText = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/**
 * The most a grab may weigh in MB, by the same rules the search used (install-wide maximum and the target's size budget),
 * with 10% slack for Usenet's yEnc overhead and par2 in client totals. Undefined when no limit applies, or when the
 * indexer already said it was over and it was grabbed anyway (an interactive pick is your call, not a surprise).
 */
export async function grabSizeCapMb(
  db: pg.Pool,
  workId: string,
  unitIds: string[],
  version: Version,
  release: Pick<IndexerRelease, 'title' | 'sizeBytes' | 'protocol'>,
): Promise<number | undefined> {
  if (release.protocol === 'soulseek') return undefined;
  const w = await workInfo(db, workId);
  if (!w) return undefined;
  const episodes = unitIds.length || 1;
  const cap = sizeCapMb(parse(release.title), await targetFor(db, workId, version), {
    runtimeMinutes: w.runtime ? w.runtime * episodes : undefined, episodes, ...(await engineOptions(db)),
  });
  if (cap === undefined) return undefined;
  if (release.sizeBytes && release.sizeBytes > 0 && release.sizeBytes / 1e6 > cap) return undefined;
  return cap * (release.protocol === 'usenet' ? 1.1 : 1);
}

/** The reason a real size is over the cap, or undefined when it fits (or is unknown). */
export function overSizeCap(realBytes: number | undefined, capMb: number | undefined, claimedBytes?: number): string | undefined {
  if (realBytes === undefined || capMb === undefined || realBytes / 1e6 <= capMb) return undefined;
  const said = claimedBytes && claimedBytes > 0 ? `the indexer said ${mbText(claimedBytes / 1e6)}` : 'the indexer gave no size';
  return `Really ${mbText(realBytes / 1e6)}, over your ${mbText(capMb)} limit (${said})`;
}

/** Monitored, in the library, and (movies) out by the release-date setting. Unreleased movies count as searched. */
export async function searchable(db: pg.Pool, w: WorkInfo): Promise<boolean> {
  if (w.kind === 'artist') return false;
  const { rows: [{ monitored, added, active } = { monitored: false, added: false, active: false }] } = await db.query(
    `select monitored, added_at is not null as added, status = 'active' as active from work where id = $1`,
    [w.id],
  );
  if (!monitored || !added || !active) return false;
  if (await movieAvailable(db, w)) return true;
  await db.query(`update work set last_search_at = now() where id = $1`, [w.id]);
  return false;
}

/** Automatic search for everything a work still wants: grab the best acceptable release per want, or wait out the target's delay. */
export async function searchWork(db: pg.Pool, workId: string, f?: Fetch) {
  const w = await workInfo(db, workId);
  if (!w || !(await searchable(db, w))) return;
  await db.query(`update work set last_search_at = now() where id = $1`, [workId]);
  for (const version of isMusicKind(w.kind) ? [null] : [null, ...await versionsOf(db, workId)]) await searchVersion(db, w, version, f);
}

/** Extra versions kept for a work, as quality target ids. */
export async function versionsOf(db: pg.Pool | pg.ClientBase, workId: string): Promise<string[]> {
  const { rows: [r] } = await db.query<{ v: string[] | null }>(`select array(select jsonb_array_elements_text(coalesce(metadata->'versions', '[]'))) as v from work where id = $1`, [workId]);
  return r?.v ?? [];
}

/** Episodes searched one by one per run when a season search didn't turn them up. */
const EPISODE_FALLBACK = 10;

async function searchVersion(db: pg.Pool, w: WorkInfo, version: Version, f?: Fetch) {
  const target = await targetFor(db, w.id, version);
  const list = await wants(db, w, version, target);
  // Three or more episodes of one season: one season search serves them all, instead of one search per episode.
  const singles = [...Map.groupBy(list.filter((x) => x.episodes?.length === 1), (x) => x.season!)].filter(([, eps]) => eps.length >= 3);
  const batched = new Set(singles.flatMap(([, eps]) => eps));
  const fallback: Want[] = [];
  const sceneRules = w.kind === 'series' ? await getSceneMappings(db, w.id).catch(() => []) : [];
  for (const [season, eps] of singles) {
    const raw = await searchIndexers(db, w, { season, unitIds: [], label: `Season ${season}` }, 'automatic', f, undefined, sceneRules);
    for (const want of eps) if (!(await decideWant(db, w, want, target, version, f, raw))) fallback.push(want);
  }
  // ponytail: the fallback takes the first episodes each run; the rest get theirs on later runs once those are found.
  for (const want of [...list.filter((x) => !batched.has(x)), ...fallback.slice(0, EPISODE_FALLBACK)]) await decideWant(db, w, want, target, version, f);
}

const waitingOnly = (d: Ranked | undefined) => d && !d.accepted && d.rejections.length === 1 && d.rejections[0]!.startsWith('Waiting up to');

/** Searches (or reuses `raw` results) for one want and grabs the best acceptable release. False when nothing matched. */
async function decideWant(db: pg.Pool, w: WorkInfo, want: Want, target: QualityTarget, version: Version, f?: Fetch, raw?: IndexerRelease[]) {
  const workId = w.id;
  if (await activeGrab(db, workId, want.unitIds, version)) return true;
  const { decisions } = await findReleases(db, workId, want, f, version, 'automatic', { raw });
  if (raw && !decisions.length) return false; // not in the season results: searched on its own instead
  const current = await currentFile(db, workId, want.unitIds, version);
  const opts = await engineOptions(db);
  const acceptable = decisions.filter((d) => d.accepted && (!current || isUpgrade(current, d.candidate, target, opts)));
  const best = acceptable[0];
  await logActivity(db, {
    kind: 'search', workId,
    message: best ? `Searched for ${want.label}: chose ${best.release.title}` : decisions.length ? `Searched for ${want.label}: nothing met your Quality Target` : `Searched for ${want.label}: no releases found`,
    data: { considered: decisions.length, accepted: decisions.filter((d) => d.accepted).length, top: decisions.slice(0, 10).map((d) => ({ title: d.release.title, indexer: d.release.indexer, verdict: d.verdict, rejections: d.rejections, accepted: d.accepted })) },
  });
  if (!best) {
    // The best release is only held back by the target's delay: record it in the pending queue and look again when it's over.
    if (waitingOnly(decisions[0]) && target.delay) {
      const episodes = want.unitIds.length || 1;
      const compareCtx: Context = {
        runtimeMinutes: w.runtime ? w.runtime * episodes : undefined,
        episodes,
        originalLanguage: w.original_language ?? undefined,
        ...opts,
      };
      await scheduleAfterDelay(db, workId, want, target, decisions[0]!.candidate.ageMinutes, {
        release: decisions[0]!.release,
        verdict: decisions[0]!.verdict,
        reason: decisions[0]!.rejections[0] ?? 'Waiting for a better release',
        version,
        ctx: compareCtx,
      });
    }
    return decisions.length > 0;
  }
  // A release whose real size breaks the limit is blocklisted by grab(): try the next one.
  for (const pick of acceptable) {
    try {
      await grab(db, workId, want.unitIds, pick, f, version, { skipIfActive: true });
      return true;
    } catch (err) {
      if (!(err instanceof TooLargeError)) throw err;
    }
  }
  return true;
}

function compareSortKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function isBetterPendingCandidate(
  incoming: IndexerRelease,
  existing: IndexerRelease,
  target: QualityTarget,
  ctx: Context,
): boolean {
  const targetNoDelay: QualityTarget = { ...target, delay: undefined };
  const candInc = candidateOf(incoming);
  const candExt = candidateOf(existing);
  const evalInc = evaluate(candInc, targetNoDelay, ctx);
  const evalExt = evaluate(candExt, targetNoDelay, ctx);
  if (evalInc.accepted !== evalExt.accepted) return evalInc.accepted;
  const keyDiff = compareSortKeys(evalInc.sortKey, evalExt.sortKey);
  if (keyDiff !== 0) return keyDiff > 0;
  if (incoming.guid !== existing.guid && (candInc.seeders ?? 0) !== (candExt.seeders ?? 0)) {
    return (candInc.seeders ?? 0) > (candExt.seeders ?? 0);
  }
  return false;
}

async function scheduleAfterDelay(
  db: pg.Pool,
  workId: string,
  want: Want,
  target: QualityTarget,
  ageMinutes = 0,
  held?: { release: IndexerRelease; verdict: string; reason: string; version: Version; ctx?: Context },
) {
  const waitMin = Math.max(1, Math.ceil(target.delay!.minutes - ageMinutes));
  const grabAfter = new Date(Date.now() + waitMin * 60000);
  if (held) {
    const pubDate = held.release.publishedAt ? new Date(held.release.publishedAt) : null;
    const serialized = {
      ...held.release,
      publishedAt: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString() : undefined,
    };
    const existing = await db.query<{ id: string; release: IndexerRelease }>(
      `select id, release from pending_release where work_id = $1 and want_label = $2 and coalesce(version, '') = coalesce($3, '') and status = 'pending' limit 1`,
      [workId, want.label, held.version],
    );
    if (existing.rows[0]) {
      const compareCtx = held.ctx ?? (await engineOptions(db));
      if (!isBetterPendingCandidate(held.release, existing.rows[0].release, target, compareCtx)) {
        return;
      }
      await db.query(
        `update pending_release set release = $2, verdict = $3, reason = $4, grab_after = $5, unit_ids = $6, updated_at = now() where id = $1 and status = 'pending'`,
        [existing.rows[0].id, serialized, held.verdict, held.reason, grabAfter, want.unitIds],
      );
    } else {
      await db.query(
        `insert into pending_release (work_id, unit_ids, version, want_label, release, verdict, reason, grab_after)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [workId, want.unitIds, held.version, want.label, serialized, held.verdict, held.reason, grabAfter],
      );
    }
    publish('queue', { pending: true });
  }
  await enqueue(db, 'search-work', { workId }, { runAfter: grabAfter, dedupeKey: `search-work:${workId}:delay` });
  await logActivity(db, { kind: 'delay', workId, message: `Waiting ${waitMin} min for a better release of ${want.label}` });
}

type PendingRow = {
  id: string;
  work_id: string;
  unit_ids: string[];
  version: string | null;
  want_label: string;
  release: IndexerRelease & { _retryCount?: number };
  verdict: string;
};

/** Revalidates whether a held release is still eligible under current monitoring, version, units, target, and library state. */
async function revalidatePendingRow(
  db: pg.Pool,
  row: PendingRow,
): Promise<{ eligible: false } | { eligible: true; unitIds: string[]; verdict: string }> {
  if (await activeGrab(db, row.work_id, row.unit_ids, row.version)) return { eligible: false };
  const w = await workInfo(db, row.work_id);
  if (!w || !(await searchable(db, w))) return { eligible: false };
  if (row.version) {
    if (isMusicKind(w.kind) || w.kind === 'artist') return { eligible: false };
    const activeVersions = await versionsOf(db, row.work_id);
    if (!activeVersions.includes(row.version)) return { eligible: false };
  }
  if (await isReleaseBlocklisted(db, row.work_id, row.release)) {
    return { eligible: false };
  }
  const target = await targetFor(db, row.work_id, row.version);
  const ws = await wants(db, w, row.version, target);
  if (!ws.length) return { eligible: false };
  const sceneRules = w.kind === 'series' ? await getSceneMappings(db, w.id).catch(() => []) : [];
  const parsed = parse(row.release.title);
  const want = ws.find((x) => {
    if (row.unit_ids.length > 0 && x.unitIds.length > 0 && !x.unitIds.some((u) => row.unit_ids.includes(u))) return false;
    return matches(w, x, parsed, row.release.title, sceneRules);
  });
  if (!want) return { eligible: false };
  if (await activeGrab(db, row.work_id, want.unitIds, row.version)) return { eligible: false };
  const current = await currentFile(db, row.work_id, want.unitIds, row.version);
  const episodes = want.unitIds.length || 1;
  const ctx: Context = {
    runtimeMinutes: w.runtime ? w.runtime * episodes : undefined,
    episodes,
    originalLanguage: w.original_language ?? undefined,
    current,
    ...(await engineOptions(db)),
  };
  const evalRes = evaluate(candidateOf(row.release), { ...target, delay: undefined }, ctx);
  if (!evalRes.accepted) return { eligible: false };
  return { eligible: true, unitIds: want.unitIds, verdict: evalRes.verdict };
}

/** Grabs pending releases whose delay window has elapsed using an atomic claim, revalidation, and failure backoff. */
export async function processPendingReleases(db: pg.Pool, f?: Fetch): Promise<{ grabbed: number; expired: number }> {
  let grabbed = 0, expired = 0;
  const maxInspect = 100;
  const maxGrabs = 25;
  for (let i = 0; i < maxInspect && grabbed < maxGrabs; i++) {
    // Atomically claim one due pending release so competing workers, manual grabs, and cancellations cannot overlap.
    const { rows: [row] } = await db.query<PendingRow>(
      `with due as (
         select id from pending_release
         where status = 'pending' and grab_after <= now()
         order by grab_after asc, id asc
         limit 1
         for update skip locked
       )
       update pending_release p
       set status = 'grabbed', updated_at = now()
       from due
       where p.id = due.id
       returning p.id, p.work_id, p.unit_ids, p.version, p.want_label, p.release, p.verdict`,
    );
    if (!row) break;

    const check = await revalidatePendingRow(db, row);
    if (!check.eligible) {
      await db.query(`update pending_release set status = 'expired', updated_at = now() where id = $1`, [row.id]);
      expired++;
      continue;
    }

    const { _retryCount, ...cleanRelease } = row.release;
    let grabId: string | undefined;
    let failed = false;
    try {
      grabId = await grab(db, row.work_id, check.unitIds, { release: cleanRelease, verdict: check.verdict }, f, row.version, { skipIfActive: true });
    } catch {
      failed = true;
    }

    if (grabId) {
      grabbed++;
    } else if (failed && await activeGrab(db, row.work_id, check.unitIds, row.version)) {
      // Grab row already persisted before a post-insert error: keep claimed so it is never duplicated.
      grabbed++;
    } else {
      // Back off failed / unconfigured-client holds so they stay retryable without occupying the front of the queue.
      const attempts = Number(_retryCount ?? 0) + 1;
      const backoffMins = Math.min(60, 5 * 2 ** (attempts - 1));
      await db.query(
        `update pending_release
         set status = 'pending',
             grab_after = now() + make_interval(mins => $2),
             release = jsonb_set(release, '{_retryCount}', to_jsonb($3::int), true),
             updated_at = now()
         where id = $1 and status = 'grabbed'`,
        [row.id, backoffMins, attempts],
      );
    }
  }
  if (grabbed || expired) publish('queue', { pending: true });
  return { grabbed, expired };
}

/** Immediately bypasses a held release's delay and sends it to the download client using the shared atomic claim. */
export async function grabPendingNow(db: pg.Pool, pendingId: string, f?: Fetch): Promise<{ grabId?: string } | null> {
  const { rows: [row] } = await db.query<PendingRow>(
    `update pending_release
     set status = 'grabbed', updated_at = now()
     where id = $1 and status = 'pending'
     returning id, work_id, unit_ids, version, want_label, release, verdict`,
    [pendingId],
  );
  if (!row) return null;

  const { _retryCount: _, ...cleanRelease } = row.release;
  let grabId: string | undefined;
  try {
    grabId = await grab(db, row.work_id, row.unit_ids, { release: cleanRelease, verdict: row.verdict }, f, row.version, { skipIfActive: true });
  } catch (err) {
    if (!(await activeGrab(db, row.work_id, row.unit_ids, row.version))) {
      await db.query(`update pending_release set status = 'pending', updated_at = now() where id = $1 and status = 'grabbed'`, [row.id]);
    }
    throw err;
  }
  if (!grabId) {
    await db.query(`update pending_release set status = 'pending', updated_at = now() where id = $1 and status = 'grabbed'`, [row.id]);
    return { grabId: undefined };
  }
  publish('queue', { pending: true });
  return { grabId };
}

/** Cancels a held release in the pending delay queue atomically (cannot cancel a row already claimed for dispatch). */
export async function cancelPending(db: pg.Pool, pendingId: string): Promise<boolean> {
  const r = await db.query(
    `update pending_release set status = 'cancelled', updated_at = now() where id = $1 and status = 'pending' returning id`,
    [pendingId],
  );
  if (r.rowCount) publish('queue', { pending: true });
  return Boolean(r.rowCount);
}

/**
 * A release seen on an indexer's feed, judged on its own: grabbed when a monitored title wants it and it fits the
 * Quality Target, without searching every indexer again. Returns whether it was grabbed.
 */
export async function considerRelease(db: pg.Pool, workId: string, r: IndexerRelease, f?: Fetch) {
  const w = await workInfo(db, workId);
  if (!w || !(await searchable(db, w))) return false;
  if (await isReleaseBlocklisted(db, workId, r)) return false;
  if (r.passwordProtected) return false;
  const parsed = parse(r.title);
  const opts = await engineOptions(db);
  const sceneRules = w.kind === 'series' ? await getSceneMappings(db, workId).catch(() => []) : [];
  for (const version of isMusicKind(w.kind) ? [null] : [null, ...await versionsOf(db, workId)]) {
    const target = await targetFor(db, workId, version);
    const want = (await wants(db, w, version, target)).find((x) => matches(w, x, parsed, r.title, sceneRules));
    if (!want || await activeGrab(db, workId, want.unitIds, version)) continue;
    const needsSoulseekAge = Boolean(target.delay && (!target.delay.protocol || target.delay.protocol === 'soulseek'));
    const seenAt = needsSoulseekAge ? (await persistedFirstSeen(db, [r])).get(firstSeenKey(r)) : undefined;
    const effectiveRelease = seenAt && !r.publishedAt ? { ...r, publishedAt: seenAt } : r;
    const current = await currentFile(db, workId, want.unitIds, version);
    const episodes = want.unitIds.length || 1;
    const baseCtx: Context = { runtimeMinutes: w.runtime ? w.runtime * episodes : undefined, episodes, originalLanguage: w.original_language ?? undefined, ...opts };
    const ctx: Context = { ...baseCtx, current };
    const [d] = rank([candidateOf(effectiveRelease, seenAt)], target, ctx);
    if (waitingOnly(d) && target.delay) {
      await scheduleAfterDelay(db, workId, want, target, d!.candidate.ageMinutes, {
        release: effectiveRelease,
        verdict: d!.verdict,
        reason: d!.rejections[0] ?? 'Waiting for a better release',
        version,
        ctx: baseCtx,
      });
      continue;
    }
    if (!d?.accepted) continue;
    await logActivity(db, { kind: 'search', workId, message: `Spotted ${effectiveRelease.title} on ${effectiveRelease.indexer}’s feed: it fits ${want.label}`, data: { considered: 1, accepted: 1, top: [{ title: effectiveRelease.title, indexer: effectiveRelease.indexer, verdict: d.verdict, rejections: [], accepted: true }] } });
    try {
      await grab(db, workId, want.unitIds, { release: effectiveRelease, verdict: d.verdict }, f, version, { skipIfActive: true });
    } catch (err) {
      if (err instanceof TooLargeError) return false;
      throw err;
    }
    return true;
  }
  return false;
}

async function activeGrab(db: pg.Pool, workId: string, unitIds: string[], version: Version = null) {
  const r = await db.query(`select 1 from grab where work_id = $1 and status in ('grabbed', 'downloading', 'importing') and ($2::uuid[] = '{}' or unit_ids && $2::uuid[]) and ${sameVersion('release', 3)}`, [workId, unitIds, version]);
  return Boolean(r.rowCount);
}

/** Episodes of a season (all of them, or just `episodes`). */
export async function unitsFor(db: pg.Pool, workId: string, season?: number, episodes?: number[]) {
  if (season === undefined) return [];
  const { rows } = await db.query<{ id: string }>(
    `select id from unit where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and ($3::int[] is null or (numbering->'aired'->>'episode')::int = any ($3))`,
    [workId, season, episodes?.length ? episodes : null],
  );
  return rows.map((r) => r.id);
}

const MAX_NZB_BYTES = 25 * 1024 * 1024;

/** Normalized release title key for matching a download client item when its provisional ID changed (e.g. SABnzbd addurl). */
export function releaseMatchKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.(?:nzb|torrent)$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Downloads an NZB payload server-side so Muse can push it via `addfile` (giving SABnzbd/NZBGet a permanent nzo_id
 * immediately and avoiding indexer network-isolation issues). Throws if the indexer returns an HTML error/login page;
 * returns `null` on transport/HTTP failures so the caller can fall back to URL submission.
 */
async function fetchNzbPayload(url: string, fetchFn: Fetch): Promise<Uint8Array | null> {
  let res: Response;
  try {
    res = await fetchFn(url, {
      headers: { Accept: 'application/x-nzb, application/xml, text/xml, */*' },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_NZB_BYTES) return null;

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_NZB_BYTES) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    } catch {
      return null;
    }
  } else {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > MAX_NZB_BYTES) return null;
    chunks.push(buf);
    total = buf.byteLength;
  }
  if (total === 0) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 2048));
  if (/<nzb\b/i.test(head)) return bytes;
  if (/^\s*(?:<!doctype\s+html|<html\b)/i.test(head)) {
    throw new Error('Indexer returned an HTML page instead of an NZB file — check your indexer API key or login.');
  }
  return null;
}

/**
 * Sends a release to the first enabled download client for its protocol. A season pack or multi-episode release counts
 * for every episode it holds, so the other episodes don't send the same release again.
 */
export async function grab(
  db: pg.Pool,
  workId: string,
  unitIds: string[],
  d: { release: IndexerRelease; verdict?: string },
  f?: Fetch,
  version: Version = null,
  opts?: { skipIfActive?: boolean },
) {
  const lockKey = `grab:${workId}:${version ?? ''}`;
  // Non-blocking pg_try_advisory_lock with release-between-retries avoids ever deadlocking pg.Pool under bursts.
  let lockClient: pg.PoolClient | undefined;
  let locked = false;
  let unlockErr: Error | undefined;
  const maxAttempts = opts?.skipIfActive ? 1 : 40;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const c = await db.connect();
    try {
      const { rows } = await c.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as ok`, [lockKey]);
      if (rows[0]?.ok) {
        lockClient = c;
        locked = true;
        break;
      }
      c.release();
    } catch (err) {
      c.release(err as Error);
      throw err;
    }
    if (attempt + 1 < maxAttempts) {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  if (!locked || !lockClient) {
    if (opts?.skipIfActive) return undefined;
    throw Object.assign(new Error('Another download grab for this title is already in progress; try again shortly.'), { statusCode: 409 });
  }
  try {
    if (opts?.skipIfActive && await activeGrab(db, workId, unitIds, version)) return undefined;
    return await grabUnlocked(db, workId, unitIds, d, f, version);
  } finally {
    await lockClient.query(`select pg_advisory_unlock(hashtext($1))`, [lockKey]).catch((e: Error) => { unlockErr = e; });
    lockClient.release(unlockErr);
  }
}

async function grabUnlocked(db: pg.Pool, workId: string, unitIds: string[], d: { release: IndexerRelease; verdict?: string }, f?: Fetch, version: Version = null) {
  const { rows: [wk] } = await db.query<{ kind: string }>(`select kind from work where id = $1`, [workId]);
  if (version && wk && (isMusicKind(wk.kind) || wk.kind === 'artist')) {
    throw Object.assign(new Error('Extra versions are not supported for music'), { statusCode: 400 });
  }
  const p = parse(d.release.title);
  const sceneRules = await getSceneMappings(db, workId).catch(() => []);
  if (p.season !== undefined && (p.seasonPack || (p.episodes?.length ?? 0) > 1)) {
    if (sceneRules.length && !p.seasonPack && p.episodes?.length) {
      const bySeason = new Map<number, number[]>();
      for (const ep of p.episodes) {
        const m = sceneToCanonical(sceneRules, { season: p.season, episode: ep });
        const s = m ? m.season : p.season;
        const e = m ? m.episode : ep;
        const list = bySeason.get(s) ?? [];
        list.push(e);
        bySeason.set(s, list);
      }
      const extra: string[] = [];
      for (const [s, eps] of bySeason) extra.push(...(await unitsFor(db, workId, s, eps)));
      unitIds = [...new Set([...unitIds, ...extra])];
    } else if (!sceneRules.length) {
      unitIds = [...new Set([...unitIds, ...await unitsFor(db, workId, p.season, p.seasonPack ? undefined : p.episodes)])];
    }
  }
  const { rows } = await db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by created_at`);
  // The indexer's chosen client if it has one (matched by stable indexerId first, then name), else best priority for this protocol.
  const { rows: [ix] } = d.release.indexerId
    ? await db.query<IntegrationRow>(`select id, name, options from indexer where id = $1 limit 1`, [d.release.indexerId])
    : await db.query<IntegrationRow>(`select id, name, options from indexer where lower(name) = lower($1) limit 1`, [d.release.indexer ?? '']);
  const preferred = ix ? indexerOptions(ix).downloadClientId : null;
  const usable = rows.filter((r) => clientFor(r, f).protocol === d.release.protocol).sort((a, b) => clientOptions(a).priority - clientOptions(b).priority);
  const row = usable.find((r) => r.id === preferred) ?? usable[0];
  if (!row) {
    const protoLabel = d.release.protocol === 'torrent' ? 'torrent' : d.release.protocol === 'soulseek' ? 'Soulseek (slskd)' : 'Usenet';
    await raise(db, { kind: 'no-client', title: `No ${protoLabel} download client`, detail: `MUSE found ${d.release.title} but has nowhere to send it. Add a download client in Settings.`, actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings' } }], dedupeKey: `no-client:${d.release.protocol}` });
    return undefined;
  }
  const ixOpts = ix ? indexerOptions(ix) : undefined;
  if (ix && ixOpts) {
    const canGrab = await canQueryIndexer(db, ix.id, ixOpts, 'grab');
    if (!canGrab.allowed) {
      throw Object.assign(new Error(canGrab.reason ?? `Indexer ${d.release.indexer} daily grab limit reached`), { statusCode: 429 });
    }
  }
  const resolvedCategory = clientCategoryFor(row, wk?.kind);
  const effectiveSeedRatio = Math.max(ixOpts?.seedRatioLimit ?? 0, ixOpts?.minSeedRatio ?? 0, d.release.minimumRatio ?? 0);
  const effectiveSeedTime = Math.max(ixOpts?.seedTimeMinutes ?? 0, ixOpts?.minSeedTimeMinutes ?? 0, d.release.minimumSeedTimeMinutes ?? 0);
  const addReq: AddRequest = {
    url: d.release.downloadUrl,
    name: d.release.title,
    ...(resolvedCategory ? { category: resolvedCategory } : {}),
    ...(clientOptions(row).addPaused ? { paused: true } : {}),
    ...(d.release.protocol === 'torrent' && effectiveSeedRatio > 0 ? { seedRatioLimit: effectiveSeedRatio } : {}),
    ...(d.release.protocol === 'torrent' && effectiveSeedTime > 0 ? { seedTimeMinutes: effectiveSeedTime } : {}),
  };
  const sizeCap = await grabSizeCapMb(db, workId, unitIds, version, d.release);
  let realBytes: number | undefined;
  // Fetch .torrent links ourselves when the indexer needs FlareSolverr or a proxy, or when a size limit applies (to read the real size first).
  if (d.release.protocol === 'torrent' && /^https?:\/\//i.test(d.release.downloadUrl)) {
    const proxied = Boolean(ixOpts && (ixOpts.flaresolverrUrl || ixOpts.proxyUrl));
    if (proxied || sizeCap !== undefined) {
      const tFetch = proxied ? wrapIndexerFetch(f ?? fetch, { flaresolverrUrl: ixOpts!.flaresolverrUrl, proxyUrl: ixOpts!.proxyUrl }) : (f ?? fetch);
      // Only for the size check: if reading the link fails, the client still gets the link, as before.
      const resolved = proxied
        ? await resolveTorrent({ url: d.release.downloadUrl }, tFetch)
        : await resolveTorrent({ url: d.release.downloadUrl }, tFetch).catch(() => undefined);
      if (resolved?.kind === 'file') {
        delete addReq.url;
        addReq.torrentFile = resolved.data;
        realBytes = torrentSizeBytes(resolved.data);
      } else if (resolved) {
        addReq.url = resolved.uri;
      }
    }
  }
  // For Usenet, download the NZB server-side and upload via addfile so SABnzbd/NZBGet assigns a permanent nzo_id immediately.
  if (d.release.protocol === 'usenet' && /^https?:\/\//i.test(d.release.downloadUrl)) {
    const nzbFetch = ixOpts?.flaresolverrUrl || ixOpts?.proxyUrl
      ? wrapIndexerFetch(f ?? fetch, { flaresolverrUrl: ixOpts.flaresolverrUrl, proxyUrl: ixOpts.proxyUrl })
      : (f ?? fetch);
    const nzbBytes = await fetchNzbPayload(d.release.downloadUrl, nzbFetch);
    if (nzbBytes) {
      delete addReq.url;
      addReq.nzbFile = nzbBytes;
      realBytes = nzbSizeBytes(nzbBytes);
      const safeBase = sanitizeFilenameSegment(d.release.title) || 'release';
      addReq.name = safeBase.toLowerCase().endsWith('.nzb') ? safeBase : `${safeBase}.nzb`;
    }
  }
  const tooLarge = overSizeCap(realBytes, sizeCap, d.release.sizeBytes);
  if (tooLarge) {
    await addToBlocklist(db, {
      workId, title: d.release.title, guid: d.release.guid, infoHash: d.release.infoHash, indexerId: ix?.id ?? d.release.indexerId,
      indexerName: d.release.indexer, protocol: d.release.protocol, sizeBytes: realBytes, qualityLabel: qualityLabel(p), reasonCode: 'too-large', reason: tooLarge,
    });
    await logActivity(db, { kind: 'failed', workId, message: `Didn't send ${d.release.title}: ${lowerFirstChar(tooLarge)}` });
    throw new TooLargeError(`${d.release.title}: ${lowerFirstChar(tooLarge)}`);
  }
  const { id } = await clientFor(row, f).add(addReq);
  // Only burn daily grab quota AFTER the download client confirmed adding the release.
  if (ix) await recordIndexerGrabById(db, ix.id).catch(() => undefined);
  else if (d.release.indexer) await recordIndexerGrab(db, d.release.indexer).catch(() => undefined);
  const pubDate = d.release.publishedAt ? new Date(d.release.publishedAt) : null;
  const { rows: [g] } = await db.query<{ id: string }>(
    `insert into grab (work_id, unit_ids, release, verdict, client_id, client_item_id) values ($1, $2, $3, $4, $5, $6) returning id`,
    [
      workId,
      unitIds,
      {
        ...d.release,
        ...(ix ? { indexerId: ix.id, indexer: ix.name || d.release.indexer } : {}),
        publishedAt: pubDate && !Number.isNaN(pubDate.getTime()) ? pubDate.toISOString() : undefined,
        ...(version ? { version } : {}),
      },
      d.verdict ?? null,
      row.id,
      id,
    ],
  );
  await db.query(
    `update pending_release set status = 'expired', updated_at = now()
     where work_id = $1 and status = 'pending' and coalesce(version, '') = coalesce($2, '') and ($3::uuid[] = '{}' or unit_ids && $3::uuid[])`,
    [workId, version, unitIds],
  );
  await logActivity(db, { kind: 'grabbed', workId, message: `Sent ${d.release.title} to ${row.name}`, data: { grabId: g!.id, verdict: d.verdict, indexer: d.release.indexer } });
  await notifyHook.send?.(db, { type: 'grabbed', workId, quality: d.release.title });
  void dispatchAutomationHooks(db, { event: 'grab', workId, quality: d.release.title, message: `Sent ${d.release.title} to ${row.name}` }, { fetch: f }).catch(() => undefined);
  return g!.id;
}

/** Set by the notifications module. */
export type NotifyPayload = { type: string; workId?: string; quality?: string; message?: string; userId?: string; user?: string; title?: string; episode?: string; url?: string };
export const notifyHook: { send?: (db: pg.Pool, e: NotifyPayload) => Promise<void> } = {};

// ---------- Queue ----------
let lastQueue: (QueueItem & { grabId: string; workId: string; title: string; client: string })[] = [];
export const queueSnapshot = () => lastQueue;
export function setQueueSnapshot(next: typeof lastQueue) {
  lastQueue = next;
}

/** Resolves the exact remote path of a download item without doubling folder names for SABnzbd, NZBGet, rTorrent, qBittorrent, or slskd. */
export function downloadRemotePath(item: Pick<QueueItem, 'contentPath' | 'savePath' | 'name'>): string | null {
  if (item.contentPath?.trim()) return item.contentPath.trim();
  if (item.savePath?.trim()) return joinRemotePath(item.savePath.trim(), item.name);
  return null;
}

/**
 * Returns true ONLY when a download's mapped path is confirmed to be distinct from every library file path
 * for this work (so deleting client data cannot delete an in-place imported library file).
 */
export function canSafelyDeleteDownloadData(
  mappings: PathMapping[],
  clientId: string,
  item: Pick<QueueItem, 'contentPath' | 'savePath' | 'name'>,
  libraryFilePaths: string[],
  rootFolderPaths: string[] = [],
): boolean {
  const remote = downloadRemotePath(item);
  if (!remote) return false;
  const mappedRoot = resolvePath(mapPath(mappings, clientId, remote));
  const mappedSaveDir = item.savePath ? resolvePath(mapPath(mappings, clientId, item.savePath)) : dirname(mappedRoot);
  const rootSet = new Set(rootFolderPaths.map((p) => resolvePath(p)));
  for (const rootPath of rootSet) {
    if (
      rootPath === mappedRoot
      || rootPath.startsWith(mappedRoot + sep)
      || mappedRoot.startsWith(rootPath + sep)
    ) {
      return false;
    }
  }
  for (const libPath of libraryFilePaths) {
    const resolvedLib = resolvePath(libPath);
    if (
      resolvedLib === mappedRoot
      || resolvedLib.startsWith(mappedRoot + sep)
      || mappedRoot.startsWith(resolvedLib + sep)
      || (!rootSet.has(resolvedLib) && extname(resolvedLib) !== '' && resolvePath(dirname(resolvedLib)) === mappedSaveDir)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Removes a download from its client. rTorrent has no delete-data XML-RPC (d.erase only drops the entry), so with
 * deleteData MUSE deletes the item's content path itself after mapping it through remote path mappings, as Sonarr
 * does. Callers pass deleteData only after canSafelyDeleteDownloadData approved this same item. The target is
 * checked before d.erase: data that is shared or overlaps the library is kept (no d.custom5 flag either, so an
 * erase hook can't delete it); data MUSE can't see is left to the d.custom5=1 erase hook.
 */
export async function removeFromClient(
  db: pg.Pool,
  cli: Pick<DownloadClient, 'remove' | 'list'>,
  client: { id: string; implementation: string },
  itemId: string,
  deleteData: boolean,
  item?: Pick<QueueItem, 'contentPath' | 'savePath' | 'name'>,
  mappings: PathMapping[] = [],
): Promise<void> {
  const decision = deleteData && item && client.implementation.toLowerCase() === 'rtorrent'
    // Can't list the client's torrents: sharing is unknown, so keep the data.
    ? await localDeleteDecision(db, cli, client.id, itemId, item, mappings).catch(() => ({ action: 'keep' as const }))
    : undefined;
  if (decision?.action !== 'delete') {
    await cli.remove(itemId, deleteData && decision?.action !== 'keep');
    return;
  }
  const target = decision.path;
  // Persist the cleanup before d.erase, so a crash after it still deletes the data. The job waits (backing off)
  // while the torrent is still listed, so it never runs ahead of an in-progress removal.
  const dedupeKey = `delete-download-data:${client.id}:${target}`;
  await enqueue(db, 'delete-download-data', { clientId: client.id, itemId, remote: downloadRemotePath(item!) }, { dedupeKey, runAfter: new Date(Date.now() + 60_000) });
  // Also stops a job that is running right now: runOne won't requeue a job that is no longer 'running'.
  const cancel = (status: 'done' | 'failed', error: string | null) => db.query(
    `update job set status = $2, error = $3, finished_at = now() where dedupe_key = $1 and status in ('queued', 'running')`,
    [dedupeKey, status, error],
  );
  try {
    await cli.remove(itemId, true);
  } catch (err) {
    await cancel('failed', 'cancelled: the client kept the torrent, so its data stays');
    throw err;
  }
  // A failed delete stays queued for the retry job (backoff, bounded attempts).
  await rm(target, { recursive: true, force: true }).then(() => cancel('done', null), (err: Error) => {
    logHook.record?.('warn', 'download-data', `Couldn't delete ${target}: ${err.message}. Retrying later.`);
  });
}

/**
 * Job handler: retries a local delete that failed after the client already erased the item. Re-runs every safety
 * check (path mapping, library folders and files, symlinks, other torrents' data) since anything may have changed.
 * Throws so the job queue backs off and retries; on the last attempt it raises an alert instead of failing silently.
 */
export async function retryDownloadDataDelete(db: pg.Pool, payload: Record<string, unknown>, meta?: { attempts: number; maxAttempts: number }, f?: Fetch) {
  const clientId = String(payload.clientId);
  const remote = String(payload.remote);
  const { rows: [row] } = await db.query<IntegrationRow>(`select id, name, implementation, settings, enabled from download_client where id = $1`, [clientId]);
  if (!row) return;
  const [mappings, filesRes, rootsRes] = await Promise.all([
    pathMappings(db),
    db.query<{ path: string }>(`select path from file`),
    db.query<{ path: string }>(`select path from root_folder`),
  ]);
  const cli = clientFor(row, f);
  if (typeof payload.itemId === 'string') {
    const pending = (await cli.list()).some((o) => o.id.toLowerCase() === String(payload.itemId).toLowerCase());
    // Still listed: the removal is in progress (retry later), or never happened (last attempt: keep the data).
    if (pending) {
      if (meta && meta.attempts >= meta.maxAttempts) return;
      throw new Error(`${row.name} still lists the torrent; waiting for its removal before deleting ${remote}`);
    }
  }
  const item = { contentPath: remote, name: basename(remote) };
  if (!canSafelyDeleteDownloadData(mappings, clientId, item, filesRes.rows.map((r) => r.path), rootsRes.rows.map((r) => r.path))) return;
  const decision = await localDeleteDecision(db, cli, clientId, '', item, mappings);
  if (decision.action !== 'delete') return;
  const target = decision.path;
  try {
    await rm(target, { recursive: true, force: true });
    await resolve(db, `delete-download-data:${clientId}:${target}`);
  } catch (err) {
    if (meta && meta.attempts >= meta.maxAttempts) {
      await raise(db, {
        kind: 'download-data-delete-failed',
        title: `Couldn't delete download data from ${row.name}`,
        detail: `Muse removed the torrent but couldn't delete ${target} after ${meta.attempts} tries. Check that Muse can write to this folder, then delete it by hand.`,
        cause: err,
        dedupeKey: `delete-download-data:${clientId}:${target}`,
      });
    }
    throw err;
  }
}

/**
 * Decides, before the client erases an rTorrent item, what happens to its data:
 * - delete: MUSE deletes this local path itself;
 * - keep: data another torrent uses, or that may reach the library; the item is removed without its data and
 *   without the d.custom5 flag, so an erase hook can't delete it either;
 * - hook: MUSE can't see the path (no mapping, or not on its disk), so only the d.custom5 erase hook cleans up.
 */
async function localDeleteDecision(
  db: pg.Pool,
  cli: Pick<DownloadClient, 'list'>,
  clientId: string,
  itemId: string,
  item: Pick<QueueItem, 'contentPath' | 'savePath' | 'name'>,
  mappings: PathMapping[],
): Promise<{ action: 'delete'; path: string } | { action: 'keep' } | { action: 'hook' }> {
  const remote = downloadRemotePath(item);
  if (!remote) return { action: 'hook' };
  // Shared data (cross-seeds, a shared save folder): compared in the client's own paths, so it holds unmapped too.
  const others = await cli.list(); // throws: the caller keeps the data, and the retry job retries later
  for (const o of others) {
    if (o.id.toLowerCase() === itemId.toLowerCase()) continue;
    const content = downloadRemotePath(o);
    if (content && (isPathInside(remote, content) || isPathInside(content, remote))) return { action: 'keep' };
    if (o.savePath && isPathInside(remote, o.savePath)) return { action: 'keep' };
  }
  // Unmapped: the same pathname on MUSE's side may be a different folder, so never act on it.
  const mapping = findMatchingPathMapping(mappings, clientId, remote);
  if (!mapping) return { action: 'hook' };
  const local = resolvePath(mapPath(mappings, clientId, remote));
  if (local === resolvePath(mapping.local)) return { action: 'keep' }; // the mapped download folder itself
  const real = await realpath(local).catch(() => undefined);
  if (!real) return { action: 'hook' };
  // The library-overlap checks are lexical: any symlink on the path could lead into the library.
  if (real !== local) return { action: 'keep' };
  // Compare with canonical library folders too, in case a library folder is itself a symlink.
  const roots = (await db.query<{ path: string }>(`select path from root_folder`)).rows.map((r) => r.path);
  for (const root of await Promise.all(roots.map((r) => realpath(r).catch(() => resolvePath(r))))) {
    if (isPathInside(root, local) || isPathInside(local, root)) return { action: 'keep' };
  }
  return { action: 'delete', path: local };
}

/** Polls all enabled download clients via single-writer TrackedDownloadService (Muse grabs + external category items). */
export async function checkQueue(db: pg.Pool, f?: Fetch) {
  const { syncTrackedDownloads } = await import('./tracked-downloads.ts');
  await syncTrackedDownloads(db, f);
}

export async function failGrab(
  db: pg.Pool,
  g: { id: string; work_id: string; client_item_id: string; release: IndexerRelease },
  reason: string,
  row: IntegrationRow,
  handling: Config['downloads'],
  f?: Fetch,
  item?: Pick<QueueItem, 'contentPath' | 'savePath' | 'name'>,
) {
  const updated = await db.query(
    `update grab set status = 'failed', error = $2, updated_at = now()
     where id = $1 and status not in ('imported', 'failed')`,
    [g.id, reason],
  );
  if (!updated.rowCount) return;
  await addToBlocklist(db, {
    workId: g.work_id,
    title: g.release.title,
    guid: g.release.guid,
    infoHash: g.release.infoHash,
    indexerId: g.release.indexerId,
    indexerName: g.release.indexer,
    protocol: g.release.protocol,
    sizeBytes: g.release.sizeBytes,
    qualityLabel: qualityLabel(parse(g.release.title)),
    reasonCode: 'download-failed',
    reason,
  });
  if (handling.removeFailed && g.client_item_id) {
    const [mappings, filesRes, rootsRes] = await Promise.all([
      pathMappings(db),
      db.query<{ path: string }>(`select path from file where work_id = $1`, [g.work_id]),
      db.query<{ path: string }>(`select path from root_folder`),
    ]);
    const deleteData = item
      ? canSafelyDeleteDownloadData(mappings, row.id, item, filesRes.rows.map((r) => r.path), rootsRes.rows.map((r) => r.path))
      : false;
    await removeFromClient(db, clientFor(row, f), row, g.client_item_id, deleteData, item, mappings).catch(() => undefined);
  }
  await logActivity(db, { kind: 'failed', workId: g.work_id, message: `${g.release.title} failed (${reason}).${handling.redownloadFailed ? ' Trying another release.' : ''}` });
  await notifyHook.send?.(db, { type: 'failed', workId: g.work_id, message: reason });
  if (handling.redownloadFailed) await enqueue(db, 'search-work', { workId: g.work_id }, { dedupeKey: `search-work:${g.work_id}:${g.id.slice(0, 8)}` });
}

// ---------- Remote path mappings ----------
export { findMatchingPathMapping, localPath, mapPath, pathMappings, type PathMapping };

const exists = (p: string) => access(p).then(() => true, () => false);
const isDirPath = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);

/**
 * Where a download MUSE can't see probably is: scans container mounts, download-named folders, and shared parent
 * volumes to find the matching local folder. Strictly refuses to suggest any path that overlaps a library root folder.
 */
export async function guessMapping(db: pg.Pool, remote: string, extra: string[] = []): Promise<{ remote: string; local: string } | undefined> {
  const roots = (await db.query<{ path: string }>(`select path from root_folder`)).rows.map((r) => resolvePath(r.path));
  const norm = remote.replace(/\\/g, '/').replace(/\/+$/, '');
  const isWin = remote.includes('\\') || /^[a-zA-Z]:/.test(remote);
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return undefined;

  /**
   * Ensures a suggested download mapping will NEVER land inside or contain a library root folder
   * (e.g. refuses suggesting `/data/media/movies` or `/data/media` when `/data/media/movies` is a library root).
   */
  const isSafeLocalTarget = (localBase: string, mappedTarget: string): boolean => {
    const resBase = resolvePath(localBase);
    const resTarget = resolvePath(mappedTarget);
    if (resBase === '/' || resBase === '/config' || resBase === '/cache') return false;
    // Never map directly into a library root folder
    if (roots.some((r) => isPathInside(r, resBase))) return false;
    // Never let the resulting mapped download path overlap any library root folder (either inside or wrapping it)
    if (roots.some((r) => isPathInside(r, resTarget) || isPathInside(resTarget, r))) return false;
    return true;
  };

  const [containerMounts, existingMappings] = await Promise.all([
    readContainerUserMounts(),
    pathMappings(db),
  ]);
  const mappedLocalBases = existingMappings
    .flatMap((m) => [m.local, dirname(m.local)])
    .filter((mp) => {
      const res = resolvePath(mp);
      return res !== '/' && res !== '/config' && res !== '/cache' && !roots.some((r) => isPathInside(r, res));
    });
  const nonLibraryMounts = containerMounts.filter((mp) => {
    const res = resolvePath(mp);
    return !roots.some((r) => isPathInside(r, res));
  });

  const parentScanSeeds = [
    ...new Set([
      ...extra,
      ...mappedLocalBases,
      ...nonLibraryMounts,
      '/downloads',
      '/media',
      '/data',
      '/mnt',
      '/srv',
      '/share',
      '/volume1',
      ...roots.flatMap((r) => [dirname(dirname(r)), dirname(r)]),
    ]),
  ].filter((b) => b && b !== '/' && b !== '.');

  // Discover 1-level download-like subfolders under container mounts and common parents (e.g. /media/downloads, /data/downloads).
  const headLower = parts[0]!.toLowerCase();
  const discoveredDownloadDirs: string[] = [];
  for (const seed of parentScanSeeds) {
    const entries = await readdir(seed, { withFileTypes: true }).catch(() => null);
    if (!entries) continue;
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const lower = e.name.toLowerCase();
      if (lower === headLower || DOWNLOAD_FOLDER_HINT_RE.test(e.name)) {
        const sub = join(seed, e.name);
        const resSub = resolvePath(sub);
        if (!roots.some((r) => isPathInside(r, resSub) || isPathInside(resSub, r))) {
          discoveredDownloadDirs.push(sub);
        }
      }
    }
  }

  // Priority order: explicit extra bases -> non-library container mounts -> discovered download folders -> common mounts -> root parents.
  const bases = [
    ...new Set([
      ...extra,
      ...mappedLocalBases,
      ...nonLibraryMounts,
      ...discoveredDownloadDirs,
      '/downloads',
      '/media',
      '/data',
      '/mnt',
      '/srv',
      '/share',
      '/volume1',
      ...roots.flatMap((r) => [dirname(dirname(r)), dirname(r)]),
    ]),
  ].filter((b) => b && b !== '/' && b !== '.');

  // 1. Longest trailing match under a candidate base (e.g. /downloads/torrents/movies -> base /media/downloads).
  for (let i = 1; i < parts.length; i++) {
    const tail = parts.slice(i).join('/');
    const prefix = isWin ? parts.slice(0, i).join('\\') : `/${parts.slice(0, i).join('/')}`;
    for (const base of bases) {
      const candidate = join(base, tail);
      if (candidate === norm) continue;
      if (!isSafeLocalTarget(base, candidate)) continue;
      if (await exists(candidate)) {
        return { remote: prefix, local: base };
      }
    }
  }

  // 2. Parent-tail match when a category subfolder doesn't exist on disk yet
  //    (e.g. /downloads/torrents/movies where /media/downloads/torrents already exists -> map /downloads -> /media/downloads).
  if (parts.length >= 3) {
    for (let i = 1; i < parts.length - 1; i++) {
      const parentTail = parts.slice(i, -1).join('/');
      const fullTail = parts.slice(i).join('/');
      const prefix = isWin ? parts.slice(0, i).join('\\') : `/${parts.slice(0, i).join('/')}`;
      for (const base of bases) {
        const parentCandidate = join(base, parentTail);
        const fullCandidate = join(base, fullTail);
        if (fullCandidate === norm) continue;
        if (!isSafeLocalTarget(base, fullCandidate) || !isSafeLocalTarget(base, parentCandidate)) continue;
        if (await isDirPath(parentCandidate)) {
          return { remote: prefix, local: base };
        }
      }
    }
  }

  // 3. Full-path or top-segment match under a shared parent mount (e.g. /downloads -> /media/downloads).
  const head = parts[0]!;
  const headPrefix = isWin ? head : `/${head}`;
  for (const base of bases) {
    const fullCandidate = join(base, parts.join('/'));
    const headLocal = join(base, head);
    if (fullCandidate !== norm && isSafeLocalTarget(headLocal, fullCandidate) && await exists(fullCandidate)) {
      return { remote: headPrefix, local: headLocal };
    }
    if (parts.length > 1) {
      const mappedTarget = join(headLocal, parts.slice(1).join('/'));
      if (headLocal !== `/${head}` && isSafeLocalTarget(headLocal, mappedTarget) && await isDirPath(headLocal)) {
        return { remote: headPrefix, local: headLocal };
      }
    }
  }
  return undefined;
}

// ---------- Import and rename ----------
export const VIDEO = /\.(mkv|mp4|m4v|avi|ts|m2ts|webm|wmv|mov)$/i;
export const AUDIO = /\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|ape|wv|dsf)$/i;
/** Side files that travel with a media file of the same name (Settings → Files and import → extra files). */
const sideFiles = (m: Config['media']) => {
  const exts = m.extraFileExtensions.split(',').map((e) => e.trim().replace(/^\./, '').toLowerCase()).filter((e) => /^[a-z0-9]{1,8}$/.test(e));
  return m.importExtraFiles && exts.length ? new RegExp(`\\.(${exts.join('|')})$`, 'i') : undefined;
};
const unsafe = (s: string) => sanitizeFilenameSegment(s);

/** Colons in titles become what Settings → Files and import says (file systems don't allow them). */
export function replaceColons(s: string, mode: Config['media']['colonReplacement']) {
  if (mode === 'dash') return s.replace(/:/g, '-');
  if (mode === 'spaceDash') return s.replace(/\s*:/g, ' -');
  if (mode === 'smart') return s.replace(/:(?=\s)/g, ' -').replace(/:/g, '-');
  return s;
}

/** Several episodes in one file, as S01E01 grows: S01E01-E03, S01E01-03, S01E01E02E03 or S01E01.S01E02.S01E03. */
export function multiEpisode(season: number, episodes: number[], style: Config['media']['multiEpisodeStyle']) {
  const p = (n: number) => String(n).padStart(2, '0');
  const first = `S${p(season)}E${p(episodes[0]!)}`;
  if (episodes.length < 2) return first;
  if (style === 'range') return `${first}-${p(episodes.at(-1)!)}`;
  if (style === 'repeat') return `${first}${episodes.slice(1).map((e) => `E${p(e)}`).join('')}`;
  if (style === 'duplicate') return episodes.map((e) => `S${p(season)}E${p(e)}`).join('.');
  return `${first}-E${p(episodes.at(-1)!)}`;
}

export type NamingFormat = {
  movieFolder: string;
  movieFile: string;
  seriesFolder: string;
  seasonFolder: string;
  episodeFile: string;
  artistFolder?: string;
  albumFolder?: string;
  trackFile?: string;
};

export const DEFAULT_NAMING: NamingFormat = {
  movieFolder: '{title} ({year})',
  movieFile: '{title} ({year}) [{quality}]',
  seriesFolder: '{title} ({year})',
  seasonFolder: 'Season {season:00}',
  episodeFile: '{title} - S{season:00}E{episode:00} - {episodeTitle} [{quality}]',
  artistFolder: '{artist}',
  albumFolder: '{album} ({year})',
  trackFile: '{track:00} - {trackTitle}',
};

export const NAMING_PRESETS: Record<string, { label: string; description: string; format: NamingFormat }> = {
  standard: {
    label: 'Plain names (the default)',
    description: 'Title and year, with the quality at the end of the file name.',
    format: { ...DEFAULT_NAMING },
  },
  plex: {
    label: 'Names Plex recognises',
    description: 'Adds the TMDB or TVDB id and the edition in the form Plex reads, so Plex matches each title correctly.',
    format: {
      movieFolder: '{title} ({year}) {tmdb-{tmdbId}}',
      movieFile: '{title} ({year}) {tmdb-{tmdbId}} {edition-{edition}} [{quality}]',
      seriesFolder: '{title} ({year}) {tvdb-{tvdbId}}',
      seasonFolder: 'Season {season:00}',
      episodeFile: '{title} ({year}) - S{season:00}E{episode:00} - {episodeTitle} [{quality}]',
      artistFolder: '{artist}',
      albumFolder: '{album} ({year})',
      trackFile: '{track:00} - {trackTitle}',
    },
  },
  jellyfin: {
    label: 'Names Jellyfin and Emby recognise',
    description: 'Adds the TMDB or TVDB id in the bracket form Jellyfin and Emby read, so each title matches correctly.',
    format: {
      movieFolder: '{title} ({year}) [tmdbid-{tmdbId}]',
      movieFile: '{title} ({year}) [tmdbid-{tmdbId}] - [{quality}]',
      seriesFolder: '{title} ({year}) [tvdbid-{tvdbId}]',
      seasonFolder: 'Season {season:00}',
      episodeFile: '{title} S{season:00}E{episode:00} {episodeTitle} [{quality}]',
      artistFolder: '{artist}',
      albumFolder: '{album} ({year})',
      trackFile: '{track:00} - {trackTitle}',
    },
  },
  muse: {
    label: 'Names with a Muse id',
    description: 'Adds the Muse id to each folder and file, so Muse always knows which title a file belongs to, even if the title or year in the name changes.',
    format: {
      movieFolder: '{title} ({year}) {muse-{museId}}',
      movieFile: '{title} ({year}) {muse-{museId}} [{quality}]',
      seriesFolder: '{title} ({year}) {muse-{museId}}',
      seasonFolder: 'Season {season:00}',
      episodeFile: '{title} ({year}) - S{season:00}E{episode:00} - {episodeTitle} [{quality}]',
      artistFolder: '{artist} {muse-{museId}}',
      albumFolder: '{album} ({year})',
      trackFile: '{track:00} - {trackTitle}',
    },
  },
  mediainfo: {
    label: 'Names with full media details',
    description: 'Adds the quality, video and audio formats, channels, edition and release group to the file name.',
    format: {
      movieFolder: '{title} ({year}) {tmdb-{tmdbId}}',
      movieFile: '{title} ({year}) {edition-{edition}} [{quality} {videoCodec} {audioCodec} {audioChannels}]-{releaseGroup}',
      seriesFolder: '{title} ({year}) {tvdb-{tvdbId}}',
      seasonFolder: 'Season {season:00}',
      episodeFile: '{title} ({year}) - S{season:00}E{episode:00} - {episodeTitle} [{quality} {videoCodec} {audioCodec}]-{releaseGroup}',
      artistFolder: '{artist}',
      albumFolder: '{album} ({year}) [{audioFormat}]',
      trackFile: '{track:00} - {trackTitle}',
    },
  },
};

export function formatName(fmt: string, v: Record<string, string | number | undefined>, colons: Config['media']['colonReplacement'] = 'delete'): string {
  const out = fmt.replace(/\{(\w+)(?::(0+))?\}/g, (_m, k: string, pad?: string) => {
    const val = v[k];
    if (val === undefined || val === '') return '';
    return pad && typeof val === 'number' ? String(val).padStart(pad.length, '0') : String(val);
  });
  return unsafe(
    replaceColons(out, colons)
      .replace(/\{(?:muse|tmdb|tvdb|imdb|edition)-\s*\}/gi, '')
      .replace(/\[(?:museid|tmdbid|tvdbid|imdbid)-\s*\]/gi, '')
      .replace(/\(\s*\)|\[\s*\]|\{\s*\}/g, ''),
  )
    .replace(/(\s*-\s*)+$/g, '')
    .replace(/ - (?=- )/g, '')
    .replace(/ - (?=\[)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function previewNaming(input: Partial<NamingFormat>, colons: Config['media']['colonReplacement'] = 'smart') {
  const n = { ...DEFAULT_NAMING, ...input };
  const movieVars = {
    title: 'Tears of Steel', year: 2012, quality: '2160p WEB-DL Dolby Vision', resolution: '2160p', source: 'WEB-DL',
    hdr: 'Dolby Vision', videoCodec: 'H.265', audioCodec: 'Atmos', audioChannels: '5.1', edition: 'Extended',
    releaseGroup: 'GROUP', tmdbId: '133701', imdbId: 'tt2285752', museId: 'ms_m_01KCH8A2B3C4D5E6F7G8H9J0K1',
  };
  const tvVars = {
    title: 'Pioneer One', year: 2010, season: 1, episode: 1, episodeTitle: 'Earthfall',
    quality: '2160p WEB-DL HDR10', resolution: '2160p', source: 'WEB-DL', hdr: 'HDR10',
    videoCodec: 'H.265', audioCodec: 'DD+', audioChannels: '5.1', releaseGroup: 'GROUP',
    tmdbId: '33050', tvdbId: '170551', imdbId: 'tt1748166', museId: 'ms_s_01KCH8A2B3C4D5E6F7G8H9J0K2',
  };
  const musicVars = {
    artist: 'Chris Zabriskie', album: 'Cylinders', title: 'Cylinders', year: 2012,
    track: 1, trackTitle: 'Cylinder One', audioFormat: 'FLAC 24-bit', museId: 'ms_ar_01KCH8A2B3C4D5E6F7G8H9J0K3',
  };
  return {
    movie: `${formatName(n.movieFolder, movieVars, colons)}/${formatName(n.movieFile, movieVars, colons)}.mkv`,
    episode: `${formatName(n.seriesFolder, tvVars, colons)}/${formatName(n.seasonFolder, tvVars, colons)}/${formatName(n.episodeFile, tvVars, colons)}.mkv`,
    album: `${formatName(n.artistFolder ?? '{artist}', musicVars, colons)}/${formatName(n.albumFolder ?? '{album} ({year})', musicVars, colons)}/${formatName(n.trackFile ?? '{track:00} - {trackTitle}', musicVars, colons)}.flac`,
  };
}

export const qualityLabel = (r?: Partial<ReturnType<typeof parse>> | null) =>
  [r?.resolution, r?.source && label(r.source), r?.hdr?.[0] && label(r.hdr[0])].filter(Boolean).join(' ');

/** Where a file for this work should live, following the naming format. */
export async function plannedPath(db: pg.Pool, w: { id: string; kind: string; title: string; year: number | null; path: string | null; root_folder_id: string | null }, facts: ReturnType<typeof parse> & { file?: string; mediaInfo?: { audioChannels?: string; musicFormat?: string } }, ext: string): Promise<string | undefined> {
  const naming = { ...DEFAULT_NAMING, ...(await getSetting<Partial<NamingFormat>>(db, 'naming')) };
  const media = await getConfig(db, 'media');
  const name = (fmt: string, v: Record<string, string | number | undefined>) => formatName(fmt, v, media.colonReplacement);
  const [{ rows: aliasRows }, { rows: [workMuse] }] = await Promise.all([
    db.query<{ provider: string; value: string }>(
      `select provider, value from external_id where work_id = $1 and status = 'current'`,
      [w.id],
    ),
    db.query<{ muse_id: string | null }>(`select muse_id from work where id = $1`, [w.id]),
  ]);
  const idOf = (p: string) => aliasRows.find((a) => a.provider === p)?.value;
  const museId = workMuse?.muse_id ?? idOf('muse');
  const quality = qualityLabel(facts);
  const commonVars = {
    title: w.title,
    year: w.year ?? undefined,
    quality,
    resolution: facts.resolution,
    source: facts.source ? label(facts.source) : undefined,
    hdr: facts.hdr?.[0] ? label(facts.hdr[0]) : undefined,
    videoCodec: facts.videoCodec ? label(facts.videoCodec) : undefined,
    audioCodec: facts.atmos ? 'Atmos' : facts.audioCodecs?.[0] ? label(facts.audioCodecs[0]) : undefined,
    audioChannels: facts.mediaInfo?.audioChannels ?? facts.audioChannels,
    edition: facts.edition,
    releaseGroup: facts.releaseGroup,
    tmdbId: idOf('tmdb'),
    tvdbId: idOf('tvdb'),
    imdbId: idOf('imdb'),
    museId,
  };

  let folder = w.path;
  if (!folder && isMusicKind(w.kind)) {
    const { rows: [m] } = await db.query<{ id: string; path: string; artist: string | null; album: string | null }>(
      `select r.id, r.path, (select metadata->>'artistName' from work where id = $1) as artist, (select metadata->>'albumTitle' from work where id = $1) as album
       from root_folder r
       where r.kind = 'music'
       order by (r.id = $2::uuid) desc nulls last, r.created_at
       limit 1`,
      [w.id, w.root_folder_id],
    );
    if (!m) return undefined;
    const artist = m.artist ?? 'Unknown artist';
    const audioFormat = facts.mediaInfo?.musicFormat ? label(facts.mediaInfo.musicFormat) : undefined;
    const sub = w.kind === 'track'
      ? (m.album ? name(naming.albumFolder ?? '{album} ({year})', { album: m.album, title: m.album, year: w.year ?? undefined, artist, audioFormat, museId }) : 'Singles')
      : name(naming.albumFolder ?? '{album} ({year})', { album: w.title, title: w.title, year: w.year ?? undefined, artist, audioFormat, museId });
    folder = join(
      m.path,
      name(naming.artistFolder ?? '{artist}', { artist, title: artist, museId }),
      sub,
    );
    if (w.kind === 'album') {
      await db.query(`update work set path = $2, root_folder_id = $3 where id = $1`, [w.id, folder, m.id]);
    } else {
      // Standalone tracks share their album/Singles folder with other tracks, so keep work.path null (unique work_path index).
      await db.query(`update work set root_folder_id = $2 where id = $1 and root_folder_id is distinct from $2`, [w.id, m.id]);
    }
    w.root_folder_id = m.id;
  }
  if (!folder) {
    const kind = w.kind === 'movie' ? 'movie' : 'series';
    const { rows: [root] } = await db.query<{ id: string; path: string }>(`select id, path from root_folder where (id = $1 or ($1::uuid is null and kind = $2)) order by created_at limit 1`, [w.root_folder_id, kind]);
    if (!root) return undefined;
    folder = join(root.path, name(kind === 'movie' ? naming.movieFolder : naming.seriesFolder, commonVars));
    await db.query(`update work set path = $2, root_folder_id = $3 where id = $1`, [w.id, folder, root.id]);
  }
  if (w.kind === 'album') {
    const stem = basename(String(facts.file ?? 'track'));
    return join(folder, stem + ext);
  }
  if (w.kind === 'track') {
    const stem = name('{title}', { title: w.title }) || basename(String(facts.file ?? 'track'));
    return join(folder, stem + ext);
  }
  if (w.kind === 'movie') return join(folder, name(naming.movieFile, commonVars) + ext);
  const season = facts.season ?? facts.seasons?.[0] ?? 1;
  const ep = facts.episodes?.[0];
  const { rows: [u] } = await db.query<{ title: string | null }>(
    `select title from unit where work_id = $1 and kind = 'episode' and (numbering->'aired'->>'season')::int = $2 and (numbering->'aired'->>'episode')::int = $3`, [w.id, season, ep ?? -1],
  );
  let file = name(naming.episodeFile, { ...commonVars, season, episode: ep, episodeTitle: u?.title ?? undefined });
  // ponytail: multi-episode styles rewrite the first SxxEyy in the name; formats without one keep the first episode only.
  if (ep !== undefined && facts.episodes!.length > 1) file = file.replace(/S\d{2,}E\d{2,}/, multiEpisode(season, facts.episodes!, media.multiEpisodeStyle));
  return join(folder, name(naming.seasonFolder, { ...commonVars, season }), file + ext);
}

async function place(from: string, to: string, hardlinkOnly: boolean, minFreeSpaceMb = 0, move = false) {
  await mkdir(dirname(to), { recursive: true });
  const src = await stat(from);
  const dst = await stat(to).catch(() => undefined);
  if (dst && src.ino !== 0 && dst.ino === src.ino && dst.dev === src.dev) return;

  const tmp = join(dirname(to), `.${basename(to)}.muse-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const copyStaged = async () => {
    if (minFreeSpaceMb > 0) {
      const fs = await statfs(dirname(to));
      const freeMb = (fs.bavail * fs.bsize - src.size) / 1e6;
      if (freeMb < minFreeSpaceMb) throw new Error(`Not enough space to copy ${basename(from)}: the library drive would have ${Math.max(0, Math.round(freeMb))} MB left, under your ${minFreeSpaceMb} MB minimum.`);
    }
    await copyFile(from, tmp);
  };
  const verifyStaged = async () => {
    const staged = await stat(tmp);
    if (!staged.isFile() || staged.size !== src.size) {
      throw new Error(`Staged replacement for ${basename(to)} failed verification (expected ${src.size} bytes, got ${staged.size})`);
    }
  };

  try {
    if (move) {
      let staged = false;
      try {
        await link(from, tmp);
        staged = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (!dst && code !== 'EXDEV') {
          const moved = await rename(from, to).then(() => true, (e: NodeJS.ErrnoException) => { if (e.code !== 'EXDEV') throw e; return false; });
          if (moved) return;
        }
        await copyStaged();
        staged = true;
      }
      if (staged) {
        await verifyStaged();
        await rename(tmp, to);
        await unlink(from);
      }
      return;
    }

    try {
      await link(from, tmp);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (hardlinkOnly) throw new Error(`Couldn’t hardlink ${basename(from)} (${code}). Put downloads and the library on the same drive, or turn off hardlink-only mode.`);
      await copyStaged();
    }
    await verifyStaged();
    await rename(tmp, to);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * Moves a file to the recycle bin (Settings → Files and import) and returns where it went, for undo. Keeps the path
 * under the library folder (Show/Season 1/file) so files with the same name don't collide; stamps the move time so
 * the bin can be emptied after the configured days.
 */
export async function recycle(db: pg.Pool, path: string, root: string | null) {
  const media = await getConfig(db, 'media');
  const rel = root && path.startsWith(root + sep) ? relative(root, path) : basename(path);
  const bin = join(media.recycleBinPath || join(root ?? dirname(path), '.recycle'), rel);
  await mkdir(dirname(bin), { recursive: true });
  try {
    await rename(path, bin);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return bin; // already gone: nothing to move
    if (code !== 'EXDEV') throw err;
    await copyFile(path, bin);
    await unlink(path);
  }
  const now = new Date();
  await utimes(bin, now, now).catch(() => undefined);
  if (media.deleteEmptyFolders && root) await removeEmptyFolders(dirname(path), root);
  return bin;
}

/** Removes empty folders from `dir` upwards, never `stopAt` itself or anything outside it. */
export async function removeEmptyFolders(dir: string, stopAt: string) {
  while (dir.startsWith(stopAt + sep)) {
    if (!(await rmdir(dir).then(() => true, () => false))) return; // not empty (or gone)
    dir = dirname(dir);
  }
}

/** Empties recycle-bin files older than the configured days, and the folders they leave behind. */
export async function emptyRecycleBin(db: pg.Pool) {
  const media = await getConfig(db, 'media');
  if (!media.recycleBinDays) return 0;
  const bins = media.recycleBinPath ? [media.recycleBinPath] : (await db.query<{ path: string }>(`select path from root_folder`)).rows.map((r) => join(r.path, '.recycle'));
  const cutoff = Date.now() - media.recycleBinDays * 86_400_000;
  let removed = 0;
  const sweep = async (dir: string, bin: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await sweep(full, bin);
      else if ((await stat(full)).mtimeMs < cutoff) { await unlink(full); removed++; }
    }
    if (dir !== bin) await rmdir(dir).catch(() => undefined);
  };
  for (const bin of bins) await sweep(bin, bin);
  return removed;
}

const IN_PROGRESS_FILE_RE = /\.(part|!qb|tmp|downloading|incomplete|crdownload|aria2|nzb|torrent)$/i;
const IN_PROGRESS_DIR_RE = /^(_UNPACK_|_FAILED_)/i;
const SUBTITLE_DIR_NAMES = new Set(['subs', 'sub', 'subtitles', 'subtitle', 'subpack']);

const SUB_LANG_MAP: [RegExp, string][] = [
  [/\b(english|eng|en)\b/i, 'en'],
  [/\b(spanish|espanol|spa|es)\b/i, 'es'],
  [/\b(french|francais|fra|fre|fr)\b/i, 'fr'],
  [/\b(german|deutsch|deu|ger|de)\b/i, 'de'],
  [/\b(italian|italiano|ita|it)\b/i, 'it'],
  [/\b(portuguese|portugues|por|pt)\b/i, 'pt'],
  [/\b(japanese|jpn|ja)\b/i, 'ja'],
  [/\b(korean|kor|ko)\b/i, 'ko'],
  [/\b(chinese|mandarin|chi|zho|zh)\b/i, 'zh'],
  [/\b(dutch|nld|dut|nl)\b/i, 'nl'],
  [/\b(polish|pol|pl)\b/i, 'pl'],
  [/\b(russian|rus|ru)\b/i, 'ru'],
  [/\b(arabic|ara|ar)\b/i, 'ar'],
  [/\b(swedish|swe|sv)\b/i, 'sv'],
  [/\b(norwegian|nor|no|nb)\b/i, 'no'],
  [/\b(danish|dan|da)\b/i, 'da'],
  [/\b(finnish|fin|fi)\b/i, 'fi'],
  [/\b(turkish|tur|tr)\b/i, 'tr'],
];

/** Returns true if a sidecar filename matches `videoStem` without prefix collisions (e.g. S01E01 vs S01E010). */
function matchesExactStemPrefix(filename: string, videoStem: string): boolean {
  if (!filename.startsWith(videoStem)) return false;
  const next = filename.slice(videoStem.length, videoStem.length + 1);
  return next === '.' || next === '_' || next === '-' || next === ' ';
}

/** Formats a scene subtitle filename (e.g. `2_English.srt`, `3_English_SDH.srt`, `4_Forced.srt`) into a clean sidecar suffix (`.en.srt`, `.en.sdh.srt`, `.en.forced.srt`). */
function normalizeSceneSubtitleSuffix(subFilename: string): string {
  const ext = extname(subFilename).toLowerCase();
  const stem = basename(subFilename, extname(subFilename));
  const tokens = stem.replace(/[._-]+/g, ' ');
  let lang = '';
  for (const [re, code] of SUB_LANG_MAP) {
    if (re.test(tokens)) { lang = code; break; }
  }
  const tags: string[] = [];
  if (lang) tags.push(lang);
  if (/\b(forced|foreign)\b/i.test(tokens)) tags.push('forced');
  if (/\b(sdh|hi|cc)\b/i.test(tokens)) tags.push('sdh');
  if (!tags.length) {
    const clean = stem.replace(/^\d+[._\s-]+/, '').replace(/[^a-z0-9_-]+/gi, '.').replace(/^\.+|\.+$/g, '').toLowerCase();
    if (clean) tags.push(clean.slice(0, 24));
  }
  return `${tags.length ? `.${tags.join('.')}` : ''}${ext}`;
}

/**
 * Discovers sidecar subtitle/extra files for a media file:
 * 1. Exact stem-matched siblings in the same folder (avoiding `S01E01` vs `S01E010` collisions).
 * 2. Matching subtitles inside `Subs/` / `Subtitles/` subdirectories (including `<Subs>/<videoStem>/*.srt`
 *    and flat `<Subs>/*.srt` for single-video folders) plus any unpacked subtitle staging folders.
 */
export async function discoverSidecarSubtitles(
  videoPath: string,
  extras: RegExp,
  opts?: { isSingleVideo?: boolean; extraSubDirs?: string[] },
): Promise<{ src: string; suffix: string }[]> {
  const dir = dirname(videoPath);
  const videoStem = basename(videoPath, extname(videoPath));
  const results: { src: string; suffix: string }[] = [];
  const usedSuffixes = new Set<string>();
  const addUnique = (src: string, rawSuffix: string) => {
    const ext = extname(rawSuffix);
    const stemPart = rawSuffix.slice(0, rawSuffix.length - ext.length);
    let candidate = rawSuffix;
    let idx = 2;
    while (usedSuffixes.has(candidate.toLowerCase())) {
      candidate = `${stemPart}.${idx++}${ext}`;
    }
    usedSuffixes.add(candidate.toLowerCase());
    results.push({ src, suffix: candidate });
  };

  // 1. Sibling sidecars in the same folder with boundary-safe stem matching.
  const siblings = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of siblings) {
    if (!e.isFile() || !extras.test(e.name)) continue;
    if (!matchesExactStemPrefix(e.name, videoStem)) continue;
    addUnique(join(dir, e.name), e.name.slice(videoStem.length));
  }

  // 2. Subs / Subtitles subdirectories next to the video + any unpacked subtitle dirs.
  const subRoots: string[] = [];
  for (const e of siblings) {
    if (e.isDirectory() && SUBTITLE_DIR_NAMES.has(e.name.toLowerCase())) {
      subRoots.push(join(dir, e.name));
    }
  }
  for (const extra of opts?.extraSubDirs ?? []) {
    subRoots.push(extra);
  }

  const walkSubDir = async (subDir: string, depth: number, insideMatchedStem: boolean) => {
    if (depth > 3) return;
    const entries = await readdir(subDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = join(subDir, e.name);
      if (e.isDirectory()) {
        const dirMatchesStem = e.name.toLowerCase() === videoStem.toLowerCase();
        await walkSubDir(full, depth + 1, insideMatchedStem || dirMatchesStem);
      } else if (e.isFile() && extras.test(e.name)) {
        if (matchesExactStemPrefix(e.name, videoStem)) {
          addUnique(full, e.name.slice(videoStem.length));
        } else if (insideMatchedStem || opts?.isSingleVideo) {
          addUnique(full, normalizeSceneSubtitleSuffix(e.name));
        }
      }
    }
  };

  for (const root of subRoots) {
    await walkSubDir(root, 0, false);
  }
  return results;
}

export async function mediaFiles(p: string, media = VIDEO, rootReal?: string): Promise<string[]> {
  const s = await lstat(p).catch(() => undefined);
  if (!s || s.isSymbolicLink()) return [];
  const baseReal = rootReal ?? await realpath(p).catch(() => resolvePath(p));
  if (s.isFile()) {
    if (IN_PROGRESS_FILE_RE.test(basename(p))) return [];
    const realFile = await realpath(p).catch(() => null);
    if (!realFile || (realFile !== baseReal && !realFile.startsWith(baseReal + sep))) return [];
    if (!media.test(p)) return [];
    if (media === VIDEO && classifySampleOrCorrupt({ filePath: p, sizeBytes: s.size })) return [];
    return [p];
  }
  const out: string[] = [];
  for (const e of await readdir(p, { withFileTypes: true })) {
    if (e.name.startsWith('.muse-unpack-')) continue;
    if (e.isSymbolicLink()) continue;
    const full = join(p, e.name);
    if (e.isDirectory()) {
      if (IN_PROGRESS_DIR_RE.test(e.name)) continue;
      if (media === VIDEO && isExcludedVideoSubdir(e.name)) continue;
      out.push(...(await mediaFiles(full, media, baseReal)));
    } else if (e.isFile() && !IN_PROGRESS_FILE_RE.test(e.name) && media.test(e.name)) {
      const st = await stat(full).catch(() => null);
      if (media === VIDEO && st && classifySampleOrCorrupt({ filePath: full, sizeBytes: st.size })) continue;
      const realFile = await realpath(full).catch(() => null);
      if (realFile && (realFile === baseReal || realFile.startsWith(baseReal + sep))) out.push(full);
    }
  }
  return out;
}

export type ImportMode = 'keep' | 'move';

/**
 * Puts one file into the library under the naming format and records it: hardlinked or copied (keep), or moved. Side
 * files (subtitles) travel with it. Worse files for the same episodes go to the recycle bin. Throws with a plain reason.
 */
async function explainLibraryPlaceError(db: pg.Pool, w: WorkInfo, to: string, err: unknown): Promise<Error> {
  const e = err as NodeJS.ErrnoException;
  const code = e?.code;
  if (code !== 'EACCES' && code !== 'EPERM' && code !== 'EROFS' && code !== 'ENOENT') {
    return err instanceof Error ? err : new Error(String(err));
  }
  const { rows: allRoots } = await db.query<{ id: string; path: string; kind: string }>(`select id, path, kind from root_folder`);
  const matchedRoot = allRoots.find((r) => r.id === w.root_folder_id)
    ?? allRoots
      .filter((r) => isPathInside(r.path, to))
      .sort((a, b) => b.path.length - a.path.length)[0];
  const rootPath = matchedRoot ? normalizeRootPath(matchedRoot.path) : dirname(to);
  const probe = await probeLocalDirectory(rootPath);
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const idInfo = uid !== null ? `UID ${uid}, GID ${gid ?? uid}` : 'current user';
  const inContainer = isRunningInContainer();
  const failedPath = (e as { path?: string }).path || dirname(to);

  if (!probe.exists) {
    const kindHint = matchedRoot?.kind === 'movie' || matchedRoot?.kind === 'series' || matchedRoot?.kind === 'music'
      ? matchedRoot.kind
      : (w.kind === 'movie' ? 'movie' : isMusicKind(w.kind) ? 'music' : 'series');
    const suggested = await suggestLocalPathForRemote(db, rootPath, { kind: kindHint }).catch(() => undefined);
    const where = inContainer ? 'in this container' : 'on disk';
    const msg = suggested
      ? `Library folder ${rootPath} isn’t mounted ${where} (found ${suggested} on disk). Remap it in Settings → Folders, or update your Docker volume mount.`
      : `Library folder ${rootPath} doesn’t exist or isn’t mounted ${where} (${code} on ${failedPath}). Remap it in Settings → Folders, or update your Docker volume mount.`;
    return Object.assign(new Error(msg), { code: 'library-path-error', cause: err });
  }
  if (!probe.writable) {
    const msg = `Library folder ${rootPath} isn’t writable by Muse 360 (${idInfo}, ${code}). Check folder permissions${inContainer ? ' or container PUID/PGID' : ''}.`;
    return Object.assign(new Error(msg), { code: 'library-path-error', cause: err });
  }
  const msg = `Permission denied writing to ${failedPath} inside ${rootPath} (${idInfo}, ${code}). Check folder ownership/permissions${inContainer ? ' or container PUID/PGID' : ''}.`;
  return Object.assign(new Error(msg), { code: 'library-path-error', cause: err });
}

export async function importFile(
  db: pg.Pool,
  w: WorkInfo,
  file: string,
  releaseTitle: string,
  facts: ReturnType<typeof parse> & { file?: string; version?: string; manual?: boolean; canonicalMapped?: boolean; mediaInfo?: MediaInfo },
  mode: ImportMode = 'keep',
  sidecarOpts?: { isSingleVideo?: boolean; extraSubDirs?: string[]; fromStaging?: boolean },
) {
  const media = await getConfig(db, 'media');
  // Ephemeral unpacked staging files (e.g. /cache/unpack or /tmp) are deleted in finally — bypass hardlinkOnly and move them.
  const fileFromStaging = Boolean(sidecarOpts?.fromStaging);
  const effectiveFileMove = mode === 'move' || fileFromStaging;
  const hardlinkOnly = !effectiveFileMove && Boolean(await getSetting<boolean>(db, 'hardlinkOnly'));
  const extras = sideFiles(media);
  const planned = await plannedPath(db, w, facts, extname(file));
  // Rename off: same folder layout, original file name.
  const to = planned && !media.renameOnImport ? join(dirname(planned), basename(file)) : planned;
  if (!to) throw Object.assign(new Error(`MUSE doesn’t know where your ${w.kind === 'movie' ? 'movies' : isMusicKind(w.kind) ? 'music' : 'shows'} live. Add a folder in Settings.`), { code: 'no-root' });
  const subs = extras ? await discoverSidecarSubtitles(file, extras, sidecarOpts) : [];
  // Zero-data-loss placement: when overwriting an existing path, stage to a sibling temp path WITHOUT unlinking `file` first,
  // recycle the existing destination, atomically rename `tmpTo -> to`, and ONLY then unlink `file` if moving.
  const [src, prior] = await Promise.all([stat(file), stat(to).catch(() => undefined)]);
  if (prior && !(prior.ino === src.ino && prior.dev === src.dev)) {
    const tmpTo = `${to}.muse-tmp-${process.pid}-${Date.now()}`;
    try {
      await place(file, tmpTo, hardlinkOnly, media.minFreeSpaceMb, false);
      const { rows: [root] } = await db.query<{ path: string }>(`select path from root_folder where id = $1`, [w.root_folder_id]);
      await recycle(db, to, root?.path ?? null);
      await rename(tmpTo, to);
      if (effectiveFileMove) await unlink(file).catch(() => undefined);
    } catch (err) {
      await unlink(tmpTo).catch(() => undefined);
      throw await explainLibraryPlaceError(db, w, to, err);
    }
  } else {
    try {
      await place(file, to, hardlinkOnly, media.minFreeSpaceMb, effectiveFileMove);
    } catch (err) {
      throw await explainLibraryPlaceError(db, w, to, err);
    }
  }
  const destStem = to.replace(/\.[^.]+$/, '');
  const sidecarHardlinkOnly = mode === 'keep' && Boolean(await getSetting<boolean>(db, 'hardlinkOnly'));
  for (const sub of subs) {
    const subInStaging = fileFromStaging && isPathInside(dirname(file), sub.src);
    await place(sub.src, destStem + sub.suffix, subInStaging ? false : sidecarHardlinkOnly, 0, subInStaging || mode === 'move').catch(() => undefined);
  }
  const s = await stat(to);
  const probed = facts.mediaInfo ? null : await probeFile(to).catch(() => null);
  const enrichedFacts = probed ? mergeMediaInfo(facts, probed) : facts;
  const { rows: [nf] } = await db.query<{ id: string }>(
    `insert into file (work_id, path, size, mtime, release_title, facts) values ($1, $2, $3, $4, $5, $6)
     on conflict (path) do update set size = excluded.size, mtime = excluded.mtime, release_title = excluded.release_title, facts = excluded.facts returning id`,
    [w.id, to, s.size, s.mtime, releaseTitle, enrichedFacts],
  );
  if (!isMusicKind(w.kind)) {
    await mapFileUnits(db, w.id);
    await replaceOlder(db, w, nf!.id, to);
  }
  return to;
}

/** Shared finalizer: advances approved requests for a newly imported work (holding for media server confirmation if connected). */
export async function finalizeImportedWorkRequests(db: pg.Pool, w: Pick<WorkInfo, 'id' | 'kind'>, releaseFacts: ReturnType<typeof parse>) {
  const confirmingKinds = w.kind === 'movie' || w.kind === 'series' ? ['plex', 'jellyfin', 'emby'] : [];
  const hasServer = confirmingKinds.length > 0
    && (await db.query(`select 1 from media_server where kind = any ($1::text[]) limit 1`, [confirmingKinds])).rowCount! > 0;
  if (hasServer) {
    await db.query(`update request set status = 'imported' where work_id = $1 and status = 'approved'`, [w.id]);
  } else {
    const { rows: reqs } = await db.query<{ user_id: string | null }>(
      `update request set status = 'available' where work_id = $1 and status = 'approved' returning user_id`,
      [w.id],
    );
    for (const r of reqs) await notifyHook.send?.(db, { type: 'request.available', workId: w.id, userId: r.user_id ?? undefined, quality: qualityLabel(releaseFacts) });
  }
  const { autoResolveIssuesOnImport } = await import('./issue-remediation.ts');
  await autoResolveIssuesOnImport(db, w.id).catch(() => undefined);
}

const PROTECTED_JOB_DIR_NAMES = new Set([
  'movies', 'movie', 'films', 'tv', 'shows', 'series', 'music', 'audio',
  'radarr', 'sonarr', 'lidarr', 'muse', 'default', 'media', 'data', 'files',
]);

/**
 * Safely removes a completed Usenet per-job folder (e.g. `/downloads/complete/Movie.2024.1080p-GRP`)
 * after its media files have been moved into the library. Strictly refuses to remove mount roots,
 * library folders, mapped download roots, generic category folders, or any folder still containing media files.
 */
export async function cleanupUsenetJobFolder(db: pg.Pool, jobPath: string): Promise<boolean> {
  const lst = await lstat(jobPath).catch(() => null);
  if (!lst || !lst.isDirectory() || lst.isSymbolicLink()) return false;
  const resJob = resolvePath(jobPath);
  if (resJob === '/' || resJob === '/config' || resJob === '/cache') return false;
  const name = basename(resJob);
  if (!name || DOWNLOAD_FOLDER_HINT_RE.test(name) || PROTECTED_JOB_DIR_NAMES.has(name.toLowerCase())) return false;

  const [{ rows: rootRows }, { rows: clientRows }, mappings, mounts] = await Promise.all([
    db.query<{ path: string }>(`select path from root_folder`),
    db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client`),
    pathMappings(db),
    readContainerUserMounts(),
  ]);
  // Protect any configured custom download client category folder name (e.g. 4k-movies, anime, tv-hd).
  const configuredCatNames = new Set(clientRows.flatMap((c) => allClientCategories(c)).map((c) => c.toLowerCase()));
  if (configuredCatNames.has(name.toLowerCase())) return false;
  const roots = rootRows.map((r) => resolvePath(r.path));
  if (roots.some((r) => isPathInside(r, resJob) || isPathInside(resJob, r))) return false;
  if (mounts.some((m) => resolvePath(m) === resJob)) return false;
  if (mappings.some((m) => resolvePath(m.local) === resJob)) return false;

  const [remVideo, remAudio] = await Promise.all([
    mediaFiles(jobPath, VIDEO).catch(() => ['keep']),
    mediaFiles(jobPath, AUDIO).catch(() => ['keep']),
  ]);
  if (remVideo.length > 0 || remAudio.length > 0) return false;

  await rm(jobPath, { recursive: true, force: true });
  return true;
}

/** Syncs a linked tracked_download row (if any) when grab-based import progresses, blocks, or finishes. */
async function syncTrackedForGrab(
  db: pg.Pool,
  grabId: string,
  patch: {
    state: string;
    status?: 'ok' | 'warning' | 'error';
    stage?: string | null;
    statusMessages?: { code: string; message: string }[];
    localPath?: string | null;
  },
) {
  await db.query(
    `update tracked_download
     set state = $2,
         status = coalesce($3, status),
         stage = $4,
         status_messages = coalesce($5::jsonb, status_messages),
         local_path = coalesce($6, local_path),
         importing_started_at = case when $2 = 'importing' then now() else null end,
         updated_at = now()
     where grab_id = $1`,
    [
      grabId,
      patch.state,
      patch.status ?? null,
      patch.stage ?? null,
      patch.statusMessages ? JSON.stringify(patch.statusMessages) : null,
      patch.localPath ?? null,
    ],
  ).catch(() => undefined);
}

/** Imports a finished download: moves Usenet downloads (and cleans empty job folders) or hardlinks/copies torrents into the library. */
export async function importDownload(db: pg.Pool, grabId: string, path: string | null, remote: string | null = path, opts?: { force?: boolean; retry?: boolean; fetch?: Fetch }) {
  // Per-grab advisory lock prevents concurrent automated import and manual rescue from colliding on disk.
  const lockClient = await db.connect();
  let locked = false;
  let unlockErr: Error | undefined;
  try {
    const lockRes = await lockClient.query<{ locked: boolean }>(`select pg_try_advisory_lock(hashtext($1)) as locked`, [`import-grab:${grabId}`]);
    locked = Boolean(lockRes.rows[0]?.locked);
    if (!locked) return;

    const { rows: [g] } = await db.query<{
      work_id: string;
      status: string;
      release: IndexerRelease & { version?: string };
      unit_ids: string[];
      client_id: string | null;
      client_item_id: string | null;
      client: string | null;
      client_impl: string | null;
      client_settings: Record<string, unknown> | null;
      client_options: Record<string, unknown> | null;
      client_enabled: boolean | null;
    }>(
      `select g.work_id, g.status, g.release, g.unit_ids, g.client_id, g.client_item_id,
              c.name as client, c.implementation as client_impl, c.settings as client_settings, c.options as client_options, c.enabled as client_enabled
       from grab g left join download_client c on c.id = g.client_id where g.id = $1`,
      [grabId],
    );
    if (!g || g.status === 'imported') return;
    const w = await workInfo(db, g.work_id);
    if (!w) {
      await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1 and status <> 'imported'`, [grabId, 'Title is no longer in your library']);
      await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'warning', statusMessages: [{ code: 'work-missing', message: 'Title is no longer in your library.' }] });
      return;
    }
    if (!path) {
      const reason = 'Download client did not report a file path for this completed download';
      await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1 and status <> 'imported'`, [grabId, reason]);
      await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'warning', statusMessages: [{ code: 'missing-path', message: reason }] });
      return;
    }
    const claimStatuses = opts?.force || opts?.retry
      ? ['grabbed', 'downloading', 'importing', 'failed']
      : ['grabbed', 'downloading', 'importing'];
    const claimed = await db.query(
      `update grab set status = 'importing', updated_at = now() where id = $1 and status = any($2::text[])`,
      [grabId, claimStatuses],
    );
    if (!claimed.rowCount) return;
    await syncTrackedForGrab(db, grabId, { state: 'importing', status: 'ok', stage: 'probing', localPath: path });

    const wantExt = isMusicKind(w.kind) ? AUDIO : VIDEO;
    const isUsenet = g.release?.protocol === 'usenet'
      || g.client_impl?.toLowerCase() === 'sabnzbd'
      || g.client_impl?.toLowerCase() === 'nzbget';
    let unpacked: Awaited<ReturnType<typeof unpackDownloadArchives>> = null;
    let unpackedSubs: Awaited<ReturnType<typeof unpackDownloadArchives>> = null;
    let unpackMissingTool: string | null = null;
    let unpackFatalError: { code: 'ARCHIVE_ENCRYPTED' | 'ARCHIVE_CORRUPT' | 'ARCHIVE_UNSAFE'; message: string } | null = null;
    try {
      if (!(await exists(path))) {
        const rawRemote = remote ?? path;
        let healedPath: string | null = null;
        if (g.client_id) {
          const discovered = await discoverClientPathMapping(db, g.client_id, [{ remotePath: rawRemote, name: g.release.title }]);
          if (discovered && !discovered.ambiguous) {
            const candidatePath = mapPath(
              [{ id: 'healed', clientId: g.client_id, remote: discovered.remote, local: discovered.local }],
              g.client_id,
              rawRemote,
            );
            if (await exists(candidatePath)) {
              await applySelfHealedPathMapping(db, {
                clientId: g.client_id,
                clientName: g.client ?? 'Download client',
                discovered,
                workId: w.id,
                excludeGrabId: grabId,
              });
              healedPath = candidatePath;
            }
          }
        }
        if (!healedPath) {
          await syncTrackedForGrab(db, grabId, {
            state: 'import_blocked',
            status: 'error',
            stage: null,
            statusMessages: [{ code: 'path-mismatch', message: `Container path ${rawRemote} is not readable by Muse.` }],
          });
          return cantSeeDownload(db, grabId, g, w, path, rawRemote);
        }
        path = healedPath;
      }
      const { rows: rootRows } = await db.query<{ path: string }>(`select path from root_folder`);
      const resSource = resolvePath(path);
      const sourceOutsideLibrary = !rootRows.some((r) => {
        const resRoot = resolvePath(r.path);
        return isPathInside(resRoot, resSource) || isPathInside(resSource, resRoot);
      });
      let files = await mediaFiles(path, wantExt);
      const dlCfg = await getConfig(db, 'downloads');
      if (!files.length && dlCfg.autoUnpack) {
        await syncTrackedForGrab(db, grabId, { state: 'importing', status: 'ok', stage: 'unpacking', localPath: path });
        try {
          unpacked = await unpackDownloadArchives(path);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'MISSING_UNPACK_TOOL') unpackMissingTool = (err as Error).message;
          else if (code === 'ARCHIVE_ENCRYPTED' || code === 'ARCHIVE_CORRUPT' || code === 'ARCHIVE_UNSAFE') {
            unpackFatalError = { code, message: (err as Error).message };
          }
        }
        if (unpacked) files = await mediaFiles(unpacked.stagingDir, wantExt);
      } else if (files.length && !isMusicKind(w.kind) && dlCfg.autoUnpack) {
        // Also extract packed scene subtitle archives (Subs/*.rar) alongside already-unpacked video files.
        const subArchives = await findSubtitleArchives(path);
        if (subArchives.length) {
          unpackedSubs = await unpackDownloadArchives(path, subArchives).catch(() => null);
        }
      }
      if (!files.length) {
        const kindWord = isMusicKind(w.kind) ? 'audio' : 'video';
        const detail = unpackFatalError?.message ?? unpackMissingTool ?? `No ${kindWord} files found in ${path}.`;
        await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, unpackFatalError?.message ?? unpackMissingTool ?? `No ${kindWord} files in the download`]);
        if (unpackFatalError) {
          const reasonCode = unpackFatalError.code === 'ARCHIVE_ENCRYPTED'
            ? 'encrypted-archive'
            : unpackFatalError.code === 'ARCHIVE_UNSAFE'
              ? 'unsafe-archive'
              : 'corrupt-archive';
          await addToBlocklist(db, {
            workId: w.id,
            title: g.release.title,
            guid: g.release.guid,
            infoHash: g.release.infoHash,
            indexerId: g.release.indexerId,
            indexerName: g.release.indexer,
            protocol: g.release.protocol,
            sizeBytes: g.release.sizeBytes,
            qualityLabel: qualityLabel(parse(g.release.title)),
            reasonCode,
            reason: unpackFatalError.message,
          }).catch(() => undefined);
          await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'error', stage: null, statusMessages: [{ code: reasonCode, message: detail }] });
          await raise(db, { kind: 'import-failed', workId: w.id, title: `Blocklisted bad archive for ${w.title}`, detail, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
          if (dlCfg.redownloadFailed) {
            await enqueue(db, 'search-work', { workId: w.id }, { dedupeKey: `search-work:${w.id}:${grabId.slice(0, 8)}` }).catch(() => undefined);
          }
          return;
        }
        await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'error', stage: null, statusMessages: [{ code: 'no-media-files', message: detail }] });
        await raise(db, { kind: 'import-failed', workId: w.id, title: `Couldn’t import ${g.release.title}`, detail, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
        return;
      }
      if (w.kind === 'track') {
        const matched = files.filter((file) => matchesTrackFile(file, w));
        if (matched.length !== 1) {
          const reason = matched.length === 0
            ? `Couldn’t verify which audio file in ${path} matches “${w.title}” (${files.length} audio ${files.length === 1 ? 'file' : 'files'} found). Choose the file to import manually.`
            : `Multiple audio files in ${path} match “${w.title}” (${matched.map((f) => basename(f)).join(', ')}). Choose which file to import manually.`;
          await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, reason]);
          await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'warning', stage: null, statusMessages: [{ code: 'import-ambiguous', message: reason }] });
          await raise(db, {
            kind: 'import-ambiguous',
            workId: w.id,
            title: `Pick the file to import for ${w.title}`,
            detail: reason,
            actions: [
              { label: 'Choose file manually', action: 'open', payload: { to: `/library-import?path=${encodeURIComponent(path)}&kind=music&autostart=1` } },
              { label: 'Dismiss', action: 'dismiss' },
            ],
            dedupeKey: `import:${grabId}`,
          });
          return;
        }
        files.splice(0, files.length, matched[0]!);
      }
      if (w.kind === 'movie' && files.length > 1) {
        // Every video would land on the one movie file name (last one wins): the film is the largest, the rest are extras.
        const sized = await Promise.all(files.map(async (file) => ({ file, size: (await stat(file)).size })));
        files = [sized.reduce((a, b) => (b.size > a.size ? b : a)).file];
      }
      const priorAlbumFiles = isMusicKind(w.kind)
        ? (await db.query<{ id: string; path: string }>(`select id, path from file where work_id = $1`, [w.id])).rows
        : [];
      const releaseFacts = parse(g.release.title);
      const sceneRules = w.kind === 'series' ? await getSceneMappings(db, w.id).catch(() => []) : [];
      const mediaCfg = await getConfig(db, 'media');
      const { renameOnImport } = mediaCfg;
      const target = await targetFor(db, w.id, g.release.version ?? null);
      const importMode: ImportMode = isUsenet && !unpacked && sourceOutsideLibrary ? 'move' : 'keep';

      // Resolve explicit unit coordinates when a manual/single-file grab pinned specific unit_ids.
      let explicitCoords: { season: number; episodes: number[] } | null = null;
      if (w.kind === 'series' && files.length === 1 && g.unit_ids?.length) {
        const { rows: unitRows } = await db.query<{ s: number | null; e: number | null }>(
          `select (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as e
           from unit where id = any($1::uuid[]) and kind = 'episode' order by s, e`,
          [g.unit_ids],
        );
        const valid = unitRows.filter((u) => u.s !== null && u.e !== null);
        const seasons = [...new Set(valid.map((u) => u.s!))];
        if (valid.length && seasons.length === 1) {
          explicitCoords = { season: seasons[0]!, episodes: valid.map((u) => u.e!) };
        }
      }

      // Preload aired (season, episode) -> unit_id map for pre-import quality comparison on series.
      const unitBySE = new Map<string, string>();
      if (w.kind === 'series') {
        const { rows: epRows } = await db.query<{ id: string; s: number | null; e: number | null }>(
          `select id, (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as e
           from unit where work_id = $1 and kind = 'episode'`,
          [w.id],
        );
        for (const u of epRows) {
          if (u.s !== null && u.e !== null) unitBySE.set(`${u.s}:${u.e}`, u.id);
        }
      }

      const imported: string[] = [];
      const blockedReasons: { code: string; message: string }[] = [];

      await syncTrackedForGrab(db, grabId, { state: 'importing', status: 'ok', stage: importMode === 'move' ? 'moving' : 'hardlinking', localPath: path });

      for (const file of files) {
        const own = parse(basename(file, extname(file)));
        // Crucial P0 fix: in multi-file TV downloads, an extra/bonus file with no episode number MUST NOT inherit
        // `releaseFacts.episodes` (otherwise it overwrites the real episode with Making.Of.mkv!).
        const isSingleFile = files.length === 1;
        let mappedSeason = own.season ?? (isSingleFile ? (explicitCoords?.season ?? releaseFacts.season) : undefined);
        let mappedEpisodes = own.episodes?.length
          ? own.episodes
          : (isSingleFile ? (explicitCoords?.episodes ?? releaseFacts.episodes) : undefined);
        let canonicalMapped = Boolean(isSingleFile && explicitCoords && !own.episodes?.length);

        if (w.kind === 'series' && sceneRules.length && !canonicalMapped) {
          if (mappedSeason !== undefined && mappedEpisodes?.length) {
            const pairs = mappedEpisodes.map((ep) => sceneToCanonical(sceneRules, { season: mappedSeason!, episode: ep }) ?? { season: mappedSeason!, episode: ep });
            const distinctSeasons = [...new Set(pairs.map((p) => p.season))];
            if (distinctSeasons.length === 1) {
              mappedSeason = distinctSeasons[0]!;
              mappedEpisodes = pairs.map((p) => p.episode);
              canonicalMapped = true;
            }
          } else if (own.absoluteEpisodes?.length || (isSingleFile && releaseFacts.absoluteEpisodes?.length)) {
            const absList = own.absoluteEpisodes?.length ? own.absoluteEpisodes : releaseFacts.absoluteEpisodes!;
            const pairs = absList
              .map((abs) => sceneToCanonical(sceneRules, { absolute: abs }))
              .filter((p): p is NonNullable<typeof p> => Boolean(p));
            const distinctSeasons = [...new Set(pairs.map((p) => p.season))];
            if (pairs.length && distinctSeasons.length === 1) {
              mappedSeason = distinctSeasons[0]!;
              mappedEpisodes = pairs.map((p) => p.episode);
              canonicalMapped = true;
            }
          }
        }
        // In a multi-file TV download, skip extras/files without identifiable episode numbers.
        if (w.kind === 'series' && files.length > 1 && !mappedEpisodes?.length) continue;

        const baseFacts = {
          ...releaseFacts,
          ...(mappedEpisodes ? { season: mappedSeason, episodes: mappedEpisodes } : {}),
          ...(canonicalMapped ? { canonicalMapped: true } : {}),
          ...(isMusicKind(w.kind) ? { file: basename(file, extname(file)) } : {}),
          ...(g.release.version ? { version: g.release.version } : {}),
        };

        const resolvedUnitIds = w.kind === 'series' && mappedSeason !== undefined && mappedEpisodes?.length
          ? mappedEpisodes.map((ep) => unitBySE.get(`${mappedSeason}:${ep}`)).filter((id): id is string => Boolean(id))
          : g.unit_ids ?? [];

        const decision = await evaluatePreImportQuality(db, {
          workId: w.id,
          workKind: w.kind,
          runtimeMin: w.runtime,
          originalLanguage: w.original_language,
          filePath: file,
          releaseTitle: g.release.title,
          facts: baseFacts,
          unitIds: resolvedUnitIds,
          version: g.release.version ?? null,
          target,
          propersMode: mediaCfg.propers,
          force: opts?.force,
        });

        if (!decision.allowed) {
          blockedReasons.push({ code: decision.code, message: decision.reason });
          continue;
        }

        const extraSubDirs = [
          ...(unpacked ? [unpacked.stagingDir] : []),
          ...(unpackedSubs ? [unpackedSubs.stagingDir] : []),
          ...(unpacked && path !== unpacked.stagingDir ? [path] : []),
        ];
        try {
          imported.push(await importFile(db, w, file, g.release.title, decision.enrichedFacts, importMode, {
            isSingleVideo: !isMusicKind(w.kind) && files.length === 1,
            extraSubDirs,
            fromStaging: Boolean(unpacked),
          }));
        } catch (err) {
          if ((err as { code?: string }).code === 'no-root') {
            await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, (err as Error).message]);
            await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'warning', stage: null, statusMessages: [{ code: 'no-root', message: (err as Error).message }] });
            await raise(db, { kind: 'no-root', title: `Add a ${w.kind === 'movie' ? 'movies' : isMusicKind(w.kind) ? 'music' : 'TV'} folder`, detail: `MUSE downloaded ${g.release.title} but doesn’t know where your ${w.kind === 'movie' ? 'movies' : isMusicKind(w.kind) ? 'music' : 'shows'} live.`, actions: [{ label: 'Open settings', action: 'open', payload: { to: '/settings?s=folders' } }], dedupeKey: `no-root:${w.kind}` });
            return;
          }
          await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, (err as Error).message]);
          await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'error', stage: null, statusMessages: [{ code: 'import-error', message: (err as Error).message }] });
          await raise(db, { kind: 'import-failed', workId: w.id, title: `Couldn’t import ${g.release.title}`, cause: err, detail: explainFailure(err), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
          return;
        }
      }
      if (!imported.length) {
        const primary = blockedReasons[0];
        const reason = primary?.message ?? `Couldn’t tell which episodes the ${files.length} files in ${path} are. Import them manually.`;
        await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, reason]);
        await syncTrackedForGrab(db, grabId, {
          state: 'import_blocked',
          status: primary?.code === 'downgrade' ? 'warning' : 'error',
          stage: null,
          statusMessages: blockedReasons.length ? blockedReasons : [{ code: 'unmatched-episodes', message: reason }],
        });
        await raise(db, { kind: 'import-failed', workId: w.id, title: primary?.code === 'downgrade' ? `Blocked downgrade for ${w.title}` : `Couldn’t import ${g.release.title}`, detail: reason, actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` });
        return;
      }
      if (isMusicKind(w.kind)) {
        // Map album tracks first so we know exactly which track units the new download covers before recycling old files.
        if (w.kind === 'album') await mapMusicFiles(db, w.id);
        const importedSet = new Set(imported);
        const { rows: [root] } = await db.query<{ path: string }>(`select path from root_folder where id = $1`, [w.root_folder_id]);
        const trackKeyFor = (p: string): { numKey?: string; stemKey?: string } => {
          const stem = basename(p, extname(p));
          const m = stem.match(/^(?:(\d)[-. ])?(\d{1,3})[\s._-]/);
          const numKey = m ? `${m[1] ? Number(m[1]) : 1}:${Number(m[2])}` : undefined;
          const cleanStem = norm(stripTrackNumber(stripMusicDecorations(stem)));
          return { numKey, stemKey: cleanStem || undefined };
        };

        let filesToRecycle: { id: string; path: string }[] = [];
        if (w.kind === 'track') {
          filesToRecycle = priorAlbumFiles.filter((old) => !importedSet.has(old.path));
        } else if (priorAlbumFiles.length) {
          const { rows: allAlbumFiles } = await db.query<{ id: string; path: string; unit_ids: string[] }>(
            `select id, path, unit_ids from file where work_id = $1`,
            [w.id],
          );
          const byId = new Map(allAlbumFiles.map((f) => [f.id, f]));
          const newlyImportedRows = allAlbumFiles.filter((f) => importedSet.has(f.path));
          const coveredUnitIds = new Set(newlyImportedRows.flatMap((f) => f.unit_ids ?? []));
          const coveredNumKeys = new Set<string>();
          const coveredStemKeys = new Set<string>();
          for (const p of imported) {
            const k = trackKeyFor(p);
            if (k.numKey) coveredNumKeys.add(k.numKey);
            if (k.stemKey) coveredStemKeys.add(k.stemKey);
          }
          for (const old of priorAlbumFiles) {
            if (importedSet.has(old.path)) continue;
            const cur = byId.get(old.id);
            const oldUnits = cur?.unit_ids ?? [];
            const coveredByUnits = oldUnits.length > 0 && oldUnits.every((u) => coveredUnitIds.has(u));
            let coveredByName = false;
            if (!oldUnits.length) {
              const k = trackKeyFor(old.path);
              coveredByName = Boolean((k.numKey && coveredNumKeys.has(k.numKey)) || (k.stemKey && coveredStemKeys.has(k.stemKey)));
            }
            if (coveredByUnits || coveredByName) filesToRecycle.push(old);
          }
        }

        for (const old of filesToRecycle) {
          const bin = await recycle(db, old.path, root?.path ?? null);
          await db.query(`delete from file where id = $1`, [old.id]);
          await logActivity(db, { kind: 'upgraded', workId: w.id, message: `Replaced ${basename(old.path)} with a better file`, undo: { action: 'restore-file', from: bin, to: old.path } });
        }
        const { postProcessMusicImport } = await import('./music-power.ts');
        await postProcessMusicImport(db, w.id, imported).catch(() => undefined);
      }
      await db.query(`update grab set status = 'imported', error = null, updated_at = now() where id = $1`, [grabId]);
      await syncTrackedForGrab(db, grabId, { state: 'imported', status: 'ok', stage: null, statusMessages: [] });
      if (isUsenet && sourceOutsideLibrary) {
        await cleanupUsenetJobFolder(db, path).catch(() => undefined);
      }
      // Immediate Usenet history cleanup after verified import so SABnzbd/NZBGet history never balloons.
      if (isUsenet && g.client_id && g.client_item_id && g.client_impl && g.client_settings && effectiveRemoveCompleted({ implementation: g.client_impl, options: g.client_options ?? undefined })) {
        const cli = clientFor({ id: g.client_id, name: g.client ?? g.client_impl, implementation: g.client_impl, settings: g.client_settings, options: g.client_options ?? undefined, enabled: Boolean(g.client_enabled) }, opts?.fetch);
        await cli.remove(g.client_item_id, false).catch((err: unknown) => {
          logHook.record?.('warn', 'downloads', `Could not remove completed job ${g.client_item_id} from ${g.client ?? g.client_impl}: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
      await logActivity(db, { kind: 'imported', workId: w.id, message: `Imported ${g.release.title}${unpacked ? ` (unpacked ${unpacked.archives} archive${unpacked.archives === 1 ? '' : 's'})` : ''}`, data: { files: imported } });
      await notifyHook.send?.(db, { type: 'imported', workId: w.id, quality: qualityLabel(releaseFacts) });
      void dispatchAutomationHooks(db, { event: 'import', workId: w.id, title: w.title, year: w.year, kind: w.kind, quality: qualityLabel(releaseFacts), path: imported[0] }).catch(() => undefined);
      await refreshHook.refresh?.(db, [...new Set(imported.map((p) => dirname(p)))]);
      if (w.kind === 'movie' || w.kind === 'series') {
        const subPolicy = await getSetting<{ enabled?: boolean }>(db, 'subtitles.policy');
        if (subPolicy?.enabled) {
          await enqueue(db, 'fetch-subtitles', { workId: w.id }, { dedupeKey: `fetch-subtitles:${w.id}`, priority: -3 });
        }
      }
      // If a media server that confirms this kind of title is connected, hold requests in 'imported' until it indexes the file; otherwise mark available now.
      await finalizeImportedWorkRequests(db, w, releaseFacts);
    } catch (err) {
      // Transition cleanly out of 'importing' and raise attention; do not rethrow so job retry cannot resurrect cancelled/failed grabs.
      const msg = (err as Error).message || 'Unexpected import failure';
      const errCode = (err as { code?: string }).code === 'library-path-error' ? 'library-path-error' : 'unexpected-error';
      await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1 and status = 'importing'`, [grabId, msg]).catch(() => undefined);
      await syncTrackedForGrab(db, grabId, { state: 'import_blocked', status: 'error', stage: null, statusMessages: [{ code: errCode, message: msg }] });
      await raise(db, { kind: 'import-failed', workId: w.id, title: `Couldn’t import ${g.release.title}`, cause: err, detail: explainFailure(err), actions: [{ label: 'Dismiss', action: 'dismiss' }], dedupeKey: `import:${grabId}` }).catch(() => undefined);
    } finally {
      await unpacked?.cleanup();
      await unpackedSubs?.cleanup();
    }
  } finally {
    if (locked) {
      await lockClient.query(`select pg_advisory_unlock(hashtext($1))`, [`import-grab:${grabId}`]).catch((err: unknown) => {
        unlockErr = err instanceof Error ? err : new Error(String(err));
      });
    }
    lockClient.release(unlockErr);
  }
}

/**
 * The client finished a download in a folder MUSE can't see (Docker, or the client on another machine). Says so in
 * Needs attention with the mapping that would fix it, when MUSE can find the download somewhere it can see.
 */
async function cantSeeDownload(db: pg.Pool, grabId: string, g: { client_id: string | null; client: string | null; release: IndexerRelease }, w: WorkInfo, path: string, remote: string) {
  const client = g.client ?? 'Your download client';
  const guess = await guessMapping(db, remote);
  await db.query(`update grab set status = 'failed', error = $2, updated_at = now() where id = $1`, [grabId, `MUSE can’t see ${path}`]);
  await raise(db, {
    kind: 'path-mismatch', workId: w.id,
    title: `MUSE can’t see where ${client} saves downloads`,
    detail: `${client} finished ${g.release.title} in ${dirname(remote)}, but that folder doesn’t exist for MUSE. This usually means ${client} runs in Docker or on another computer, so it names folders differently.`
      + (guess ? ` MUSE found the download under ${guess.local}.` : ' Tell MUSE where that folder is in Settings → Download clients → Folder names.'),
    actions: [
      ...(guess ? [{ label: `Use ${guess.local} for ${guess.remote}`, action: 'path-mapping-add', payload: { clientId: g.client_id, ...guess, grabId, remotePath: remote } }] : []),
      { label: 'Open settings', action: 'open', payload: { to: '/settings' } },
    ],
    dedupeKey: `path-mismatch:${g.client_id ?? 'none'}`,
  });
}

/** Set by the media server module. */
export const refreshHook: { refresh?: (db: pg.Pool, paths: string[]) => Promise<void> } = {};

/** An upgrade replaces the old file: it moves to the root folder's .recycle folder (undoable), never straight to deletion. */
async function replaceOlder(db: pg.Pool, w: WorkInfo, newFileId: string, newPath: string) {
  // For TV series, only replace an older file when EVERY episode unit in the older file is covered
  // by the newly imported file (superset check `<@`), so importing S01E01.mkv never deletes S01E01-E02.mkv.
  const { rows } = await db.query<{ id: string; path: string }>(
    `select o.id, o.path from file o join file n on n.id = $1
     where o.work_id = $2 and o.id <> n.id and o.extra is null -- a better copy of the film never bins its trailers
       and (($3 = 'movie') or (cardinality(o.unit_ids) > 0 and o.unit_ids <@ n.unit_ids))
       and coalesce(o.facts->>'version', '') = coalesce(n.facts->>'version', '')`,
    [newFileId, w.id, w.kind],
  );
  for (const old of rows) {
    if (old.path === newPath) continue;
    const { rows: [root] } = await db.query<{ path: string }>(`select path from root_folder where id = $1`, [w.root_folder_id]);
    const bin = await recycle(db, old.path, root?.path ?? null);
    await db.query(`delete from file where id = $1`, [old.id]);
    await logActivity(db, { kind: 'upgraded', workId: w.id, message: `Replaced ${basename(old.path)} with a better file`, undo: { action: 'restore-file', from: bin, to: old.path } });
    void dispatchAutomationHooks(db, { event: 'upgrade', workId: w.id, title: w.title, year: w.year, kind: w.kind, path: newPath, message: `Upgraded ${basename(old.path)}` }).catch(() => undefined);
  }
}

/** Rename preview: current path vs where the naming format would put each file. */
export async function renamePlan(db: pg.Pool, workId: string) {
  const w = await workInfo(db, workId);
  if (!w) return [];
  const { rows } = await db.query<{ id: string; path: string; facts: ReturnType<typeof parse> }>(`select id, path, facts from file where work_id = $1 and extra is null order by path`, [workId]); // extras keep the names they were given
  const out = [];
  // Never plan a rename onto another file: extras or numberless episodes can resolve to the same name, and rename() would overwrite.
  const taken = new Set(rows.map((r) => r.path));
  for (const f of rows) {
    const to = await plannedPath(db, w, f.facts, extname(f.path));
    if (!to || to === f.path || taken.has(to)) continue;
    const [src, dst] = await Promise.all([stat(f.path).catch(() => undefined), stat(to).catch(() => undefined)]);
    if (dst && !(src && src.ino === dst.ino && src.dev === dst.dev)) continue; // an untracked file is already there (same inode: a case-only rename)
    taken.add(to);
    out.push({ fileId: f.id, from: f.path, to });
  }
  return out;
}

export async function applyRename(db: pg.Pool, workId: string, opts: { notifyMediaServers?: boolean; touchedDirs?: Set<string> } = {}) {
  const plan = await renamePlan(db, workId);
  const { deleteEmptyFolders } = await getConfig(db, 'media');
  const { rows: [root] } = await db.query<{ path: string | null }>(`select r.path from work w left join root_folder r on r.id = w.root_folder_id where w.id = $1`, [workId]);
  const dirs = opts.touchedDirs ?? new Set<string>();
  for (const p of plan) {
    await mkdir(dirname(p.to), { recursive: true });
    await rename(p.from, p.to);
    await db.query(`update file set path = $2 where id = $1`, [p.fileId, p.to]);
    dirs.add(dirname(p.from));
    dirs.add(dirname(p.to));
    if (deleteEmptyFolders && root?.path) await removeEmptyFolders(dirname(p.from), root.path);
  }
  if (plan.length) {
    await logActivity(db, { kind: 'renamed', workId, message: `Renamed ${plan.length} file${plan.length === 1 ? '' : 's'}`, undo: { action: 'rename-back', moves: plan.map((p) => ({ from: p.to, to: p.from })) } });
    void dispatchAutomationHooks(db, { event: 'rename', workId, path: plan[0]!.to, message: `Renamed ${plan.length} file${plan.length === 1 ? '' : 's'}` }).catch(() => undefined);
    if (opts.notifyMediaServers !== false && dirs.size) {
      await refreshHook.refresh?.(db, [...dirs]).catch(() => undefined);
    }
  }
  return plan.length;
}

/** Library-wide dry-run rename preview (up to `limit` files needing a rename). */
export async function libraryRenamePlan(db: pg.Pool, limit = 200) {
  const { rows: works } = await db.query<{ id: string; title: string; kind: string }>(
    `select distinct w.id, w.title, w.kind from work w join file f on f.work_id = w.id
     where w.added_at is not null and w.status = 'active' and w.kind in ('movie', 'series') order by w.title limit 500`,
  );
  const items: { workId: string; title: string; kind: string; fileId: string; from: string; to: string }[] = [];
  const affectedWorks = new Set<string>();
  for (const w of works) {
    if (items.length >= limit) break;
    const plan = await renamePlan(db, w.id);
    for (const p of plan) {
      affectedWorks.add(w.id);
      items.push({ workId: w.id, title: w.title, kind: w.kind, ...p });
      if (items.length >= limit) break;
    }
  }
  return { totalFiles: items.length, totalWorks: affectedWorks.size, items };
}

/** Applies naming format renames across specified works (or all library works with pending renames). */
export async function applyLibraryRename(db: pg.Pool, workIds?: string[], opts: { notifyMediaServers?: boolean } = {}) {
  const ids = workIds?.length
    ? [...new Set(workIds)]
    : [...new Set((await libraryRenamePlan(db, 500)).items.map((i) => i.workId))];
  let renamed = 0, works = 0;
  const touchedDirs = new Set<string>();
  for (const id of ids) {
    const n = await applyRename(db, id, { notifyMediaServers: false, touchedDirs });
    if (n > 0) {
      renamed += n;
      works++;
    }
  }
  if (opts.notifyMediaServers !== false && touchedDirs.size) {
    await refreshHook.refresh?.(db, [...touchedDirs]).catch(() => undefined);
  }
  return { works, renamed, touchedDirs: [...touchedDirs] };
}

export type PushReleaseInput = {
  title: string;
  downloadUrl: string;
  protocol: 'torrent' | 'usenet';
  indexer?: string;
  sizeBytes?: number;
  seeders?: number;
  publishDate?: string;
  infoHash?: string;
  guid?: string;
  categories?: number[];
  flags?: IndexerFlag[];
  dryRun?: boolean;
};

export type PushReleaseResult = {
  matched: boolean;
  workId?: string;
  workTitle?: string;
  decision: 'grabbed' | 'would-grab' | 'delayed' | 'rejected' | 'ignored';
  verdict: string;
  rejections: string[];
  grabId?: string;
};

/**
 * Evaluates a single externally pushed release (e.g. from autobrr, cross-seed, or IRC announce bots)
 * against monitored library titles and grabs (or holds via delay) immediately if it fits.
 */
export async function pushRelease(db: pg.Pool, input: PushReleaseInput, f?: Fetch): Promise<PushReleaseResult> {
  const parsed = parse(input.title);
  const parsedPubDate = input.publishDate ? new Date(input.publishDate) : new Date();
  const safePubDate = Number.isNaN(parsedPubDate.getTime()) ? new Date() : parsedPubDate;
  const release: IndexerRelease = {
    guid: input.guid || input.infoHash || `push:${input.title}`,
    title: input.title,
    downloadUrl: input.downloadUrl,
    indexer: input.indexer || 'Release Push',
    protocol: input.protocol,
    categories: input.categories ?? [],
    sizeBytes: input.sizeBytes,
    seeders: input.seeders,
    infoHash: input.infoHash,
    publishedAt: safePubDate,
    flags: input.flags,
  };

  const { rows: works } = await db.query<{ id: string; kind: string; title: string; titles: string[]; artist: string | null }>(
    `select w.id, w.kind, w.title, ${TITLES_SQL} as titles, w.metadata->>'artistName' as artist
     from work w
     left join external_id e on e.work_id = w.id and e.provider = 'tmdb' and e.status = 'current'
     left join source_record s on s.provider = 'tmdb' and s.namespace = e.namespace and s.value = e.value
     where w.added_at is not null and w.monitored and w.status = 'active' and w.kind in ('movie', 'series', 'album', 'track')`,
  );

  const parsedNorm = norm(parsed.title);
  const candidates = works.filter((w) => {
    if (isMusicKind(w.kind)) {
      return matchesMusicRelease(input.title, w.title, w.artist, w.kind as 'album' | 'track');
    }
    return w.titles.some((t) => t && norm(t) === parsedNorm);
  });

  if (!candidates.length) {
    return { matched: false, decision: 'ignored', verdict: 'No monitored title in your library matches this release name.', rejections: [] };
  }

  let bestRejection: PushReleaseResult | null = null;
  for (const cand of candidates) {
    const w = await workInfo(db, cand.id);
    if (!w || !(await searchable(db, w))) continue;
    if (await isReleaseBlocklisted(db, w.id, release)) {
      bestRejection = { matched: true, workId: w.id, workTitle: w.title, decision: 'rejected', verdict: 'Rejected: this release is blocklisted.', rejections: ['Blocklisted'] };
      continue;
    }
    const sceneRules = w.kind === 'series' ? await getSceneMappings(db, w.id).catch(() => []) : [];
    for (const version of isMusicKind(w.kind) ? [null] : [null, ...await versionsOf(db, w.id)]) {
      const target = await targetFor(db, w.id, version);
      const want = (await wants(db, w, version, target)).find((x) => matches(w, x, parsed, release.title, sceneRules));
      if (!want) {
        bestRejection ??= { matched: true, workId: w.id, workTitle: w.title, decision: 'ignored', verdict: `${w.title} does not currently need this release (already met or not matching episode/year).`, rejections: [] };
        continue;
      }
      if (await activeGrab(db, w.id, want.unitIds, version)) {
        bestRejection = { matched: true, workId: w.id, workTitle: w.title, decision: 'ignored', verdict: `${w.title} is already downloading.`, rejections: [] };
        continue;
      }
      const current = await currentFile(db, w.id, want.unitIds, version);
      const baseCtx: Context = {
        runtimeMinutes: w.runtime ? w.runtime * (want.unitIds.length || 1) : undefined,
        episodes: want.unitIds.length || 1,
        originalLanguage: w.original_language ?? undefined,
        ...(await engineOptions(db)),
      };
      const ctx: Context = { ...baseCtx, current };
      const [d] = rank([candidateOf(release)], target, ctx);
      if (!d) continue;
      if (waitingOnly(d) && target.delay) {
        if (!input.dryRun) {
          await scheduleAfterDelay(db, w.id, want, target, d.candidate.ageMinutes, {
            release,
            verdict: d.verdict,
            reason: d.rejections[0] ?? 'Waiting for a better release',
            version,
            ctx: baseCtx,
          });
        }
        return { matched: true, workId: w.id, workTitle: w.title, decision: 'delayed', verdict: d.verdict, rejections: d.rejections };
      }
      if (!d.accepted) {
        bestRejection = { matched: true, workId: w.id, workTitle: w.title, decision: 'rejected', verdict: d.verdict, rejections: d.rejections };
        continue;
      }
      if (input.dryRun) {
        return { matched: true, workId: w.id, workTitle: w.title, decision: 'would-grab', verdict: d.verdict, rejections: [] };
      }
      await logActivity(db, { kind: 'search', workId: w.id, message: `Pushed release ${release.title} (${release.indexer}): fits ${want.label}`, data: { considered: 1, accepted: 1, top: [{ title: release.title, indexer: release.indexer, verdict: d.verdict, rejections: [], accepted: true }] } });
      let grabId: string | undefined;
      try {
        grabId = await grab(db, w.id, want.unitIds, { release, verdict: d.verdict }, f, version, { skipIfActive: true });
      } catch (err) {
        if (!(err instanceof TooLargeError)) throw err;
        return { matched: true, workId: w.id, workTitle: w.title, decision: 'rejected', verdict: `Rejected: ${err.message}`, rejections: [err.message] };
      }
      if (!grabId && await activeGrab(db, w.id, want.unitIds, version)) {
        return { matched: true, workId: w.id, workTitle: w.title, decision: 'ignored', verdict: 'Already downloading.', rejections: ['Already downloading'] };
      }
      return { matched: true, workId: w.id, workTitle: w.title, decision: grabId ? 'grabbed' : 'rejected', verdict: grabId ? d.verdict : 'Accepted, but no download client is configured for this protocol.', rejections: grabId ? [] : ['No download client configured'], grabId };
    }
  }
  return bestRejection ?? { matched: true, workId: candidates[0]!.id, workTitle: candidates[0]!.title, decision: 'ignored', verdict: 'Title is not currently looking for releases.', rejections: [] };
}

export type StreamThrottleState = {
  limited: boolean;
  desiredLimited?: boolean;
  activeStreams: number;
  limitKbps: number;
  mechanism: 'cap' | 'alt';
  updatedAt: string;
  clientsUpdated: number;
  pendingClients: string[];
  /** Each client's own download limit (KB/s, 0 = unlimited) read before a cap was engaged; restored on release. */
  priorKbps?: Record<string, number>;
  /** Set by hand: it holds with nobody streaming, until it is lifted by hand or a stream comes and goes. */
  manual?: boolean;
};

/** Per-server active sessions so multi-server setups never flap throttle state. */
const sessionsByServer = new Map<string, { state?: string; local?: boolean }[]>();
const heardAt = new Map<string, number>();
/** Whether someone is watching on a connected server. One not heard from for three minutes (it is asked every half minute) is off or out of reach, and counts for nothing. */
export const streamingElsewhere = (now = Date.now()) =>
  [...sessionsByServer].some(([id, sessions]) => id !== 'muse' && now - (heardAt.get(id) ?? 0) < 3 * 60_000 && sessions.some((s) => s.state !== 'paused'));

/** Applies or releases speed throttling across every enabled download client that supports it. */
export async function applyDownloadThrottle(
  db: pg.Pool,
  limited: boolean,
  opts: { limitKbps?: number; activeStreams?: number; reason?: string; fetch?: Fetch; onlyClients?: string[]; manual?: boolean } = {},
): Promise<StreamThrottleState> {
  const [cfg, prev] = await Promise.all([
    getConfig(db, 'downloads'),
    getSetting<StreamThrottleState>(db, 'downloads.throttleState'),
  ]);
  // When releasing, release using the exact mechanism & cap that was engaged (not whatever config happens to say now).
  const targetKbps = limited
    ? (opts.limitKbps ?? cfg.throttleLimitKbps)
    : (prev?.mechanism === 'cap' ? Math.max(1, prev.limitKbps || 1) : 0);
  const mechanism: 'cap' | 'alt' = targetKbps > 0 ? 'cap' : 'alt';

  const { rows } = await db.query<IntegrationRow>(`select id, name, implementation, settings, options, enabled, category from download_client where enabled order by name`);
  const targetIds = opts.onlyClients ? new Set(opts.onlyClients) : null;
  let clientsUpdated = 0;
  const pendingClients: string[] = [];
  const priorKbps: Record<string, number> = { ...(prev?.priorKbps ?? {}) };
  for (const row of rows) {
    if (targetIds && !targetIds.has(row.id)) continue;
    const cli = clientFor(row, opts.fetch);
    if (!cli.setThrottle) continue;
    try {
      // If switching from an engaged cap to alt-speed (or vice versa) while staying limited, release the old mechanism first.
      if (limited && prev?.limited && prev.mechanism && prev.mechanism !== mechanism) {
        await cli.setThrottle(false, prev.mechanism === 'cap' ? Math.max(1, prev.limitKbps || 1) : 0, priorKbps[row.id]);
        delete priorKbps[row.id];
      }
      const before = await cli.setThrottle(limited, targetKbps, limited ? undefined : priorKbps[row.id]);
      if (!limited) delete priorKbps[row.id];
      // Remember the user's own limit once; never record Muse's own cap read back while already throttled.
      else if (typeof before === 'number' && priorKbps[row.id] === undefined
        && before !== targetKbps && !(prev?.limited && before === prev.limitKbps)) priorKbps[row.id] = before;
      clientsUpdated++;
    } catch {
      pendingClients.push(row.id);
    }
  }
  // If every targeted client failed, do not falsely flip `limited` to the requested state; retain `desiredLimited` for retry.
  const effectiveLimited = clientsUpdated === 0 && pendingClients.length > 0 ? Boolean(prev?.limited) : limited;
  const storedLimitKbps = limited
    ? targetKbps
    : (pendingClients.length > 0 && prev?.mechanism === 'cap' ? prev.limitKbps : 0);
  const storedMechanism: 'cap' | 'alt' = !limited && pendingClients.length > 0 && prev?.mechanism ? prev.mechanism : mechanism;
  const state: StreamThrottleState = {
    limited: effectiveLimited,
    desiredLimited: limited,
    activeStreams: opts.activeStreams ?? 0,
    limitKbps: storedLimitKbps,
    mechanism: storedMechanism,
    updatedAt: new Date().toISOString(),
    clientsUpdated,
    pendingClients,
    ...(Object.keys(priorKbps).length ? { priorKbps } : {}),
    ...(limited && opts.manual ? { manual: true } : {}),
  };
  await setSetting(db, 'downloads.throttleState', state);
  publish('queue', { throttle: state });
  if (clientsUpdated > 0) {
    await logActivity(db, {
      kind: 'throttle',
      message: limited
        ? `Slowed downloads${storedLimitKbps > 0 ? ` to ${storedLimitKbps} KB/s` : ' (alt-speed)'}${opts.reason ? ` — ${opts.reason}` : ''}`
        : `Restored full download speed${opts.reason ? ` — ${opts.reason}` : ''}`,
      data: state,
    });
  }
  return state;
}

/**
 * Streaming-aware QoS: engages download throttling while media playback is active and restores full speed
 * once playback finishes. Reconciles cap changes while throttled and retries any failed clients on subsequent polls.
 */
export async function syncStreamThrottle(
  db: pg.Pool,
  sessions: { state?: string; local?: boolean }[],
  f?: Fetch,
): Promise<StreamThrottleState | null> {
  const [cfg, prev] = await Promise.all([
    getConfig(db, 'downloads'),
    getSetting<StreamThrottleState>(db, 'downloads.throttleState'),
  ]);
  const matching = sessions.filter((s) => s.state !== 'paused' && (!cfg.throttleRemoteOnly || s.local === false));
  const wantLimited = cfg.throttleWhileStreaming && matching.length > 0;
  if (prev?.manual && !wantLimited) return prev;
  const prevDesired = prev?.desiredLimited ?? Boolean(prev?.limited);
  const stateChanged = Boolean(prev?.limited) !== wantLimited || prevDesired !== wantLimited;
  // A limit set by hand becomes the streams' own once someone streams, and ends with them.
  const capChanged = wantLimited && prevDesired && (Boolean(prev?.manual) || (prev?.limitKbps ?? 0) !== cfg.throttleLimitKbps);
  const hasPending = (prev?.pendingClients?.length ?? 0) > 0;
  if (!stateChanged && !capChanged && !hasPending) return prev ?? null;

  const retryOnlyPending = hasPending && prevDesired === wantLimited && !capChanged;
  const reason = wantLimited
    ? `${matching.length} active ${cfg.throttleRemoteOnly ? 'remote ' : ''}stream${matching.length === 1 ? '' : 's'}`
    : 'no active streams';
  return applyDownloadThrottle(db, wantLimited, {
    limitKbps: cfg.throttleLimitKbps,
    activeStreams: matching.length,
    reason,
    fetch: f,
    ...(retryOnlyPending ? { onlyClients: prev!.pendingClients } : {}),
  });
}

/** Aggregates live sessions across all active media servers before computing global throttle state. */
export async function syncServerStreamThrottle(
  db: pg.Pool,
  serverId: string,
  sessions: { state?: string; local?: boolean }[],
  f?: Fetch,
): Promise<StreamThrottleState | null> {
  sessionsByServer.set(serverId, sessions);
  heardAt.set(serverId, Date.now());
  const all = [...sessionsByServer.values()].flat();
  return syncStreamThrottle(db, all, f);
}

/** Whether every connected media server has said what it is playing since this process started. */
export async function everyServerHeard(db: pg.Pool): Promise<boolean> {
  const { rows } = await db.query<{ id: string }>(`select id from media_server where kind in ('plex', 'jellyfin', 'emby')`);
  return rows.every((r) => sessionsByServer.has(r.id));
}

/** Removes a stopped/deleted media server from the session map and recomputes global throttle state immediately. */
export async function removeServerStreamThrottle(db: pg.Pool, serverId: string, f?: Fetch): Promise<StreamThrottleState | null> {
  sessionsByServer.delete(serverId);
  const all = [...sessionsByServer.values()].flat();
  return syncStreamThrottle(db, all, f);
}

export { evaluate };
