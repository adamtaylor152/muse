// Milestone 4C — Live Internet Radio (Radio Browser directory search, saved household/user stations,
// custom Icecast/SHOUTcast/HLS streams, and SSRF-safe server-side live audio stream relay).
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { assertSafeSpeakerUrl, safeSpeakerFetch } from '@muse/players';
import { can } from './auth.ts';

const MAX_HLS_PLAYLIST_BYTES = 1024 * 1024; // 1 MiB cap for playlist rewriting

const HLS_MIMES = new Set([
  'application/vnd.apple.mpegurl',
  'application/x-mpegurl',
  'audio/mpegurl',
  'audio/x-mpegurl',
]);

export function isAllowedAudioRelayMime(mime: string): boolean {
  return (
    mime.startsWith('audio/')
    || mime === 'application/ogg'
    || mime === 'application/octet-stream'
    || HLS_MIMES.has(mime)
    || mime === 'video/mp2t'
    || mime === 'video/mp4'
  );
}

async function readBoundedText(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error('Upstream playlist exceeded size limit');
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function rewriteHlsPlaylist(
  text: string,
  baseUrl: string,
  relayPrefix: string,
  onRewrittenUrl?: (absUrl: string) => void,
): string {
  const toRelay = (ref: string): string | null => {
    try {
      const abs = new URL(ref, baseUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
      onRewrittenUrl?.(abs.href);
      return `${relayPrefix}${encodeURIComponent(abs.href)}`;
    } catch {
      return null;
    }
  };

  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, ref: string) => {
          const rewritten = toRelay(ref);
          return rewritten ? `URI="${rewritten}"` : `URI="${ref}"`;
        });
      }
      return toRelay(trimmed) ?? line;
    })
    .join('\n');
}

/**
 * SSRF-safe live audio/HLS relay enforcing destination validation (including redirects),
 * strict audio/HLS Content-Type allowlist, sandboxed headers, and HLS URI rewriting.
 */
export async function relayRemoteAudioStream(
  req: FastifyRequest,
  reply: FastifyReply,
  targetUrl: string,
  opts: {
    allowLoopback?: boolean;
    relayPrefix?: string;
    streamMode?: string;
    onRewrittenUrl?: (absUrl: string) => void;
  } = {},
) {
  let safeUrl: URL;
  try {
    safeUrl = await assertSafeSpeakerUrl(targetUrl.trim(), { allowLoopback: opts.allowLoopback, publicOnly: true });
  } catch (err) {
    return reply.code(400).send({ error: (err as Error).message });
  }

  const ctrl = new AbortController();
  const onClose = () => ctrl.abort();
  req.raw.on('close', onClose);
  let streaming = false;
  try {
    const { res, finalUrl } = await safeSpeakerFetch(safeUrl.href, {
      method: 'GET',
      headers: { 'user-agent': 'Muse360/1.0', icy_metadata: '0' },
      signal: ctrl.signal,
      timeoutMs: 12_000,
    }, { allowLoopback: opts.allowLoopback, publicOnly: true });

    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined);
      return reply.code(502).send({ error: `Upstream audio stream returned HTTP ${res.status}` });
    }

    const rawCt = res.headers.get('content-type') ?? '';
    const mime = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
    const parsedFinalUrl = new URL(finalUrl);
    const looksLikeM3u8Path = parsedFinalUrl.pathname.toLowerCase().endsWith('.m3u8');
    const isHlsByMime = HLS_MIMES.has(mime);
    const maybeHlsText = looksLikeM3u8Path && (mime === '' || mime === 'text/plain' || mime === 'application/octet-stream');

    reply.header('content-security-policy', "sandbox; default-src 'none'");
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
    if (opts.streamMode) reply.header('x-muse-stream-mode', opts.streamMode);

    if (isHlsByMime || maybeHlsText) {
      const playlistText = await readBoundedText(
        res.body as unknown as ReadableStream<Uint8Array>,
        MAX_HLS_PLAYLIST_BYTES,
      );
      if (!isHlsByMime && !playlistText.trimStart().startsWith('#EXTM3U')) {
        return reply.code(415).send({ error: `Unsupported upstream radio content type: ${mime || 'unknown'}` });
      }
      const prefix = opts.relayPrefix ?? '/api/music/radio/relay?url=';
      const rewritten = rewriteHlsPlaylist(playlistText, parsedFinalUrl.href, prefix, opts.onRewrittenUrl);
      reply.header('content-type', 'application/vnd.apple.mpegurl; charset=utf-8');
      return reply.send(rewritten);
    }

    if (!mime || !isAllowedAudioRelayMime(mime)) {
      await res.body.cancel().catch(() => undefined);
      return reply.code(415).send({ error: `Unsupported upstream radio content type: ${mime || 'missing'}` });
    }

    reply.header('content-type', mime || 'audio/mpeg');
    const nodeStream = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);
    const onDisconnect = () => {
      ctrl.abort();
      nodeStream.destroy();
    };
    req.raw.off('close', onClose);
    req.raw.on('close', onDisconnect);
    const detach = () => req.raw.off('close', onDisconnect);
    nodeStream.once('close', detach);
    nodeStream.once('end', detach);
    nodeStream.once('error', detach);
    streaming = true;
    return reply.send(nodeStream);
  } catch (err) {
    if (ctrl.signal.aborted) return;
    return reply.code(502).send({ error: (err as Error).message });
  } finally {
    if (!streaming) req.raw.off('close', onClose);
  }
}

export const RADIO_BROWSER_MIRRORS = [
  'https://de1.api.radio-browser.info',
  'https://de2.api.radio-browser.info',
  'https://fi1.api.radio-browser.info',
  'https://all.api.radio-browser.info',
];

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 60;

export type RadioBrowserStation = {
  stationUuid: string;
  name: string;
  streamUrl: string;
  homepage: string | null;
  favicon: string | null;
  country: string | null;
  language: string | null;
  tags: string[];
  codec: string | null;
  bitrate: number | null;
  votes: number;
  clickcount: number;
};

type SavedStationRow = {
  id: string;
  user_id: string;
  station_uuid: string | null;
  name: string;
  stream_url: string;
  homepage: string | null;
  favicon: string | null;
  country: string | null;
  language: string | null;
  tags: string[];
  codec: string | null;
  bitrate: number | null;
  created_at: string;
};

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

export function normalizeRadioBrowserStation(raw: Record<string, unknown>): RadioBrowserStation | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const streamUrl = sanitizeHttpUrl(raw.url_resolved) ?? sanitizeHttpUrl(raw.url);
  if (!name || !streamUrl) return null;
  const tagsRaw = typeof raw.tags === 'string' ? raw.tags : '';
  const tags = tagsRaw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
  const bitrateNum = typeof raw.bitrate === 'number' && Number.isFinite(raw.bitrate) && raw.bitrate > 0
    ? Math.round(raw.bitrate)
    : null;
  return {
    stationUuid: typeof raw.stationuuid === 'string' ? raw.stationuuid : streamUrl,
    name: name.slice(0, 160),
    streamUrl,
    homepage: sanitizeHttpUrl(raw.homepage),
    favicon: sanitizeHttpUrl(raw.favicon),
    country: typeof raw.country === 'string' && raw.country.trim() ? raw.country.trim().slice(0, 80) : null,
    language: typeof raw.language === 'string' && raw.language.trim() ? raw.language.trim().slice(0, 80) : null,
    tags,
    codec: typeof raw.codec === 'string' && raw.codec.trim() ? raw.codec.trim().toUpperCase().slice(0, 24) : null,
    bitrate: bitrateNum,
    votes: typeof raw.votes === 'number' && Number.isFinite(raw.votes) ? raw.votes : 0,
    clickcount: typeof raw.clickcount === 'number' && Number.isFinite(raw.clickcount) ? raw.clickcount : 0,
  };
}

function serializeSavedStation(r: SavedStationRow) {
  return {
    id: r.id,
    userId: r.user_id,
    stationUuid: r.station_uuid,
    name: r.name,
    streamUrl: r.stream_url,
    proxyUrl: `/api/music/radio/proxy/${r.id}`,
    homepage: r.homepage,
    favicon: r.favicon,
    country: r.country,
    language: r.language,
    tags: Array.isArray(r.tags) ? r.tags : [],
    codec: r.codec,
    bitrate: r.bitrate,
    createdAt: r.created_at,
  };
}

export function musicRadioRoutes(
  app: FastifyInstance,
  { db, fetch: fetchImpl, directFetch, agg, allowLoopbackSpeakers = false }: {
    db: pg.Pool;
    fetch?: typeof fetch;
    directFetch?: typeof fetch;
    agg?: Aggregator;
    allowLoopbackSpeakers?: boolean;
  },
) {
  const f = fetchImpl ?? fetch;
  const direct = directFetch ?? f;
  const cache = new Map<string, { expiresAt: number; data: RadioBrowserStation[] }>();

  function getCached(cacheKey: string): RadioBrowserStation[] | null {
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data;
    if (cached) cache.delete(cacheKey);
    return null;
  }

  function setCached(cacheKey: string, data: RadioBrowserStation[]) {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data });
  }

  function normalizeStations(rows: unknown[]): RadioBrowserStation[] {
    const normalized: RadioBrowserStation[] = [];
    const seen = new Set<string>();
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      const st = normalizeRadioBrowserStation(item as Record<string, unknown>);
      if (!st || seen.has(st.streamUrl)) continue;
      seen.add(st.streamUrl);
      normalized.push(st);
    }
    return normalized;
  }

  async function queryAggregatorDirectory(params: {
    q?: string;
    tag?: string;
    country?: string;
    limit: number;
  }): Promise<RadioBrowserStation[] | null> {
    if (!agg) return null;
    try {
      const fromAgg = await agg.musicRadioDirectory<{ stations?: unknown[] }>(params);
      if (Array.isArray(fromAgg?.stations) && fromAgg.stations.length > 0) {
        const stations = normalizeStations(fromAgg.stations);
        if (stations.length) return stations;
      }
    } catch {
      // Fall through to direct Radio Browser mirrors on aggregator failure or malformed payload
    }
    return null;
  }

  async function fetchMirror(
    fetcher: typeof fetch,
    mirror: string,
    pathAndQuery: string,
  ): Promise<{ stations?: RadioBrowserStation[]; err?: Error; fromAggregator?: boolean }> {
    try {
      const res = await fetcher(`${mirror}${pathAndQuery}`, {
        headers: { 'user-agent': 'Muse360/1.0 (https://github.com/adamtaylor152/muse)', accept: 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      const fromAgg = res.headers.has('x-muse-routed-url') || res.headers.has('x-muse-aggregator');
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return {
          err: new Error(`Radio Browser mirror returned HTTP ${res.status}`),
          fromAggregator: fromAgg,
        };
      }
      const rows = (await res.json()) as unknown;
      if (!Array.isArray(rows)) {
        return {
          err: new Error('Radio Browser returned an unexpected response'),
          fromAggregator: fromAgg,
        };
      }
      return { stations: normalizeStations(rows) };
    } catch (err) {
      return {
        err: err instanceof Error ? err : new Error('Radio Browser unreachable'),
        fromAggregator: fetcher !== direct,
      };
    }
  }

  async function queryRadioBrowser(pathAndQuery: string): Promise<RadioBrowserStation[]> {
    const cached = getCached(pathAndQuery);
    if (cached) return cached;

    let lastErr: Error | null = null;
    for (let i = 0; i < RADIO_BROWSER_MIRRORS.length; i++) {
      const mirror = RADIO_BROWSER_MIRRORS[i]!;
      // Only try the aggregator-wrapped fetch on the first mirror; if it fails (including
      // aggregator 429/403/5xx or timeout), fall back to direct Radio Browser mirrors so we
      // never stall or loop against a degraded aggregator.
      const primaryFetcher = i === 0 ? f : direct;
      const first = await fetchMirror(primaryFetcher, mirror, pathAndQuery);
      if (first.stations) {
        setCached(pathAndQuery, first.stations);
        return first.stations;
      }
      if (first.err) lastErr = first.err;
      if (i === 0 && primaryFetcher !== direct && first.fromAggregator) {
        const fallback = await fetchMirror(direct, mirror, pathAndQuery);
        if (fallback.stations) {
          setCached(pathAndQuery, fallback.stations);
          return fallback.stations;
        }
        if (fallback.err) lastErr = fallback.err;
      }
    }
    throw lastErr ?? new Error('Radio Browser directory unavailable');
  }

  app.get<{
    Querystring: { q?: string; tag?: string; country?: string; limit?: string };
  }>('/api/music/radio/search', {
    schema: {
      querystring: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: 120 },
          tag: { type: 'string', maxLength: 60 },
          country: { type: 'string', maxLength: 80 },
          limit: { type: 'string', pattern: '^\\d{1,3}$' },
        },
      },
    },
  }, async (req, reply) => {
    const limit = Math.max(1, Math.min(50, Number(req.query.limit || 24)));
    const q = req.query.q?.trim();
    const tag = req.query.tag?.trim().toLowerCase();
    const country = req.query.country?.trim();
    const qs = new URLSearchParams({
      hidebroken: 'true',
      order: 'clickcount',
      reverse: 'true',
      limit: String(limit),
    });
    if (q) qs.set('name', q);
    if (tag) qs.set('tag', tag);
    if (country) qs.set('country', country);
    const pathAndQuery = `/json/stations/search?${qs.toString()}`;
    const cached = getCached(pathAndQuery);
    if (cached) return { stations: cached };

    // Prefer the shared Muse Aggregator Radio Browser cache when available
    const fromAgg = await queryAggregatorDirectory({ q, tag, country, limit });
    if (fromAgg) {
      setCached(pathAndQuery, fromAgg);
      return { stations: fromAgg };
    }
    try {
      const stations = await queryRadioBrowser(pathAndQuery);
      return { stations };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.get<{ Querystring: { limit?: string } }>('/api/music/radio/top', {
    schema: {
      querystring: {
        type: 'object',
        properties: { limit: { type: 'string', pattern: '^\\d{1,3}$' } },
      },
    },
  }, async (req, reply) => {
    const limit = Math.max(1, Math.min(50, Number(req.query.limit || 24)));
    const pathAndQuery = `/json/stations/topclick/${limit}`;
    const cached = getCached(pathAndQuery);
    if (cached) return { stations: cached };

    const fromAgg = await queryAggregatorDirectory({ limit });
    if (fromAgg) {
      setCached(pathAndQuery, fromAgg);
      return { stations: fromAgg };
    }
    try {
      const stations = await queryRadioBrowser(pathAndQuery);
      return { stations };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  app.get('/api/music/radio/stations', async (req) => {
    const uid = req.user?.id ?? 'local';
    const { rows } = await db.query<SavedStationRow>(
      `select * from music_radio_station
        where user_id = $1 or user_id = 'local'
        order by created_at desc
        limit 200`,
      [uid],
    );
    return { stations: rows.map(serializeSavedStation) };
  });

  app.post<{
    Body: {
      stationUuid?: string | null;
      name: string;
      streamUrl: string;
      homepage?: string | null;
      favicon?: string | null;
      country?: string | null;
      language?: string | null;
      tags?: string[];
      codec?: string | null;
      bitrate?: number | null;
    };
  }>('/api/music/radio/stations', {
    schema: {
      body: {
        type: 'object',
        required: ['name', 'streamUrl'],
        additionalProperties: false,
        properties: {
          stationUuid: { type: ['string', 'null'], maxLength: 120 },
          name: { type: 'string', minLength: 1, maxLength: 160 },
          streamUrl: { type: 'string', minLength: 8, maxLength: 1024 },
          homepage: { type: ['string', 'null'], maxLength: 1024 },
          favicon: { type: ['string', 'null'], maxLength: 1024 },
          country: { type: ['string', 'null'], maxLength: 80 },
          language: { type: ['string', 'null'], maxLength: 80 },
          tags: { type: 'array', maxItems: 12, items: { type: 'string', maxLength: 40 } },
          codec: { type: ['string', 'null'], maxLength: 24 },
          bitrate: { type: ['integer', 'null'], minimum: 0, maximum: 10000 },
        },
      },
    },
  }, async (req, reply) => {
    const uid = req.user?.id ?? 'local';
    let safeStreamUrl: string;
    try {
      const parsed = await assertSafeSpeakerUrl(req.body.streamUrl.trim(), { allowLoopback: allowLoopbackSpeakers, publicOnly: true });
      safeStreamUrl = parsed.href;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    const tags = Array.isArray(req.body.tags)
      ? req.body.tags.map((t) => t.trim()).filter(Boolean).slice(0, 12)
      : [];
    const { rows: [row] } = await db.query<SavedStationRow>(
      `insert into music_radio_station (
         user_id, station_uuid, name, stream_url, homepage, favicon, country, language, tags, codec, bitrate
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (user_id, stream_url) do update set
         name = excluded.name,
         station_uuid = coalesce(excluded.station_uuid, music_radio_station.station_uuid),
         homepage = coalesce(excluded.homepage, music_radio_station.homepage),
         favicon = coalesce(excluded.favicon, music_radio_station.favicon),
         country = coalesce(excluded.country, music_radio_station.country),
         language = coalesce(excluded.language, music_radio_station.language),
         tags = excluded.tags,
         codec = coalesce(excluded.codec, music_radio_station.codec),
         bitrate = coalesce(excluded.bitrate, music_radio_station.bitrate)
       returning *`,
      [
        uid,
        req.body.stationUuid ?? null,
        req.body.name.trim(),
        safeStreamUrl,
        sanitizeHttpUrl(req.body.homepage),
        sanitizeHttpUrl(req.body.favicon),
        req.body.country?.trim() || null,
        req.body.language?.trim() || null,
        tags,
        req.body.codec?.trim().toUpperCase() || null,
        req.body.bitrate ?? null,
      ],
    );
    return reply.code(201).send(serializeSavedStation(row!));
  });

  app.delete<{ Params: { id: string } }>('/api/music/radio/stations/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const uid = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const { rows: [row] } = await db.query<{ id: string; user_id: string }>(
      `select id, user_id from music_radio_station where id = $1`,
      [req.params.id],
    );
    if (!row) return reply.code(404).send({ error: 'Radio station not found' });
    if (row.user_id !== uid && !isAdmin) {
      return reply.code(403).send({ error: 'Not allowed to remove another user’s saved station' });
    }
    await db.query(`delete from music_radio_station where id = $1`, [row.id]);
    return { ok: true };
  });

  /** SSRF-safe live audio relay for saved radio stations (prevents HTTP-on-HTTPS mixed-content blocks in browsers). */
  app.get<{ Params: { id: string } }>('/api/music/radio/proxy/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const uid = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const { rows: [row] } = await db.query<SavedStationRow>(
      `select * from music_radio_station where id = $1`,
      [req.params.id],
    );
    if (!row) return reply.code(404).send({ error: 'Radio station not found' });
    if (row.user_id !== uid && row.user_id !== 'local' && !isAdmin) {
      return reply.code(403).send({ error: 'Not allowed to access another user’s station' });
    }
    return relayRemoteAudioStream(req, reply, row.stream_url, {
      allowLoopback: allowLoopbackSpeakers,
      relayPrefix: '/api/music/radio/relay?url=',
      streamMode: 'radio-live',
    });
  });

  /**
   * Authenticated SSRF-safe audio/HLS relay for unsaved directory stations and rewritten HLS
   * playlist sub-resources (variant playlists, segments, and keys).
   */
  app.get<{ Querystring: { url: string } }>('/api/music/radio/relay', {
    schema: {
      querystring: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', minLength: 8, maxLength: 2048 },
        },
      },
    },
  }, async (req, reply) => {
    return relayRemoteAudioStream(req, reply, req.query.url, {
      allowLoopback: allowLoopbackSpeakers,
      relayPrefix: '/api/music/radio/relay?url=',
      streamMode: 'radio-live',
    });
  });
}
