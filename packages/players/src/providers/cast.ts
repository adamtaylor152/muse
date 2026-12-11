// Pure-Node Google Cast (CastV2) provider: mDNS `_googlecast._tcp.local` discovery + TLS port 8009 protobuf framing.
import tls from 'node:tls';
import { mdnsBrowse } from '../mdns.ts';
import { assertSafeSpeakerHost, type SafeNetOptions } from '../net.ts';
import type { DiscoveredEndpoint, PlayerProvider, PlayStreamRequest } from '../types.ts';

const CAST_SENDER = 'sender-0';
const CAST_RECEIVER = 'receiver-0';
const NS_CONNECTION = 'urn:x-cast:com.google.cast.tp.connection';
const NS_HEARTBEAT = 'urn:x-cast:com.google.cast.tp.heartbeat';
const NS_RECEIVER = 'urn:x-cast:com.google.cast.receiver';
const NS_MEDIA = 'urn:x-cast:com.google.cast.media';
const DEFAULT_MEDIA_RECEIVER_APP_ID = 'CC1AD845';

export type CastMessageFrame = {
  sourceId: string;
  destinationId: string;
  namespace: string;
  payloadUtf8: string;
};

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeStringField(fieldNumber: number, text: string): Buffer {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const data = Buffer.from(text, 'utf8');
  return Buffer.concat([tag, encodeVarint(data.length), data]);
}

function encodeVarintField(fieldNumber: number, val: number): Buffer {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(val)]);
}

/** Encodes a CastV2 protobuf `CastMessage` wrapped in its 4-byte big-endian length prefix. */
export function encodeCastPacket(msg: CastMessageFrame): Buffer {
  const body = Buffer.concat([
    encodeVarintField(1, 0), // protocol_version = CASTV2_1_0 (0)
    encodeStringField(2, msg.sourceId),
    encodeStringField(3, msg.destinationId),
    encodeStringField(4, msg.namespace),
    encodeVarintField(5, 0), // payload_type = STRING (0)
    encodeStringField(6, msg.payloadUtf8),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/** Decodes a CastV2 protobuf `CastMessage` body (without the 4-byte length prefix). */
export function decodeCastMessage(body: Buffer): CastMessageFrame | null {
  let pos = 0;
  let sourceId = '';
  let destinationId = '';
  let namespace = '';
  let payloadUtf8 = '';

  const readVarint = (): number | null => {
    let shift = 0;
    let out = 0;
    while (pos < body.length) {
      const b = body[pos++]!;
      out |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return out >>> 0;
      shift += 7;
      if (shift > 35) return null;
    }
    return null;
  };

  while (pos < body.length) {
    const key = readVarint();
    if (key == null) return null;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      if (readVarint() == null) return null;
    } else if (wire === 2) {
      const len = readVarint();
      if (len == null || pos + len > body.length) return null;
      const chunk = body.subarray(pos, pos + len);
      pos += len;
      if (field === 2) sourceId = chunk.toString('utf8');
      else if (field === 3) destinationId = chunk.toString('utf8');
      else if (field === 4) namespace = chunk.toString('utf8');
      else if (field === 6) payloadUtf8 = chunk.toString('utf8');
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 1) {
      pos += 8;
    } else {
      return null;
    }
  }
  if (!namespace) return null;
  return { sourceId, destinationId, namespace, payloadUtf8 };
}

type CastSessionState = {
  transportId: string | null;
  mediaSessionId: number | null;
};

const CAST_ERROR_TYPES = new Set(['LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST', 'INVALID_PLAYER_STATE']);

/** Executes a short-lived CastV2 TLS control session against a Cast speaker. */
async function withCastSession<T>(
  host: string,
  port: number,
  fn: (ctx: {
    send: (destinationId: string, namespace: string, payload: Record<string, unknown>) => void;
    waitFor: (predicate: (msg: CastMessageFrame, data: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
    nextReqId: () => number;
  }) => Promise<T>,
  timeoutMs = 7000,
  netOpts: SafeNetOptions = {},
): Promise<T> {
  await assertSafeSpeakerHost(host, netOpts);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let reqId = 1;
    let rxBuf = Buffer.alloc(0);
    const waiters: Array<{
      predicate: (msg: CastMessageFrame, data: Record<string, unknown>) => boolean;
      resolve: (data: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];

    // Cast devices use self-signed local LAN device certificates on port 8009.
    const sock = tls.connect({ host, port, rejectUnauthorized: false });
    const done = (err?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      for (const w of waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(err instanceof Error ? err : new Error('Cast session closed'));
      }
      try { sock.end(); sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(value as T);
    };

    const outerTimer = setTimeout(() => done(new Error(`Cast device ${host}:${port} timed out`)), timeoutMs);

    const send = (destinationId: string, namespace: string, payload: Record<string, unknown>) => {
      sock.write(encodeCastPacket({
        sourceId: CAST_SENDER,
        destinationId,
        namespace,
        payloadUtf8: JSON.stringify(payload),
      }));
    };

    const waitFor = (predicate: (msg: CastMessageFrame, data: Record<string, unknown>) => boolean, waitMs = 4500) =>
      new Promise<Record<string, unknown>>((res, rej) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.resolve === res);
          if (idx >= 0) waiters.splice(idx, 1);
          rej(new Error('Cast device did not respond in time'));
        }, waitMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });

    sock.on('error', (err) => {
      clearTimeout(outerTimer);
      done(err);
    });
    sock.on('data', (chunk: Buffer) => {
      try {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        while (rxBuf.length >= 4) {
          const frameLen = rxBuf.readUInt32BE(0);
          if (frameLen > 1024 * 1024) {
            clearTimeout(outerTimer);
            done(new Error('Oversized CastV2 frame'));
            return;
          }
          if (rxBuf.length < 4 + frameLen) break;
          const frameBody = rxBuf.subarray(4, 4 + frameLen);
          rxBuf = rxBuf.subarray(4 + frameLen);
          const msg = decodeCastMessage(frameBody);
          if (!msg) continue;
          let rawParsed: unknown = {};
          try { rawParsed = JSON.parse(msg.payloadUtf8 || '{}'); } catch { continue; }
          if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) continue;
          const parsed = rawParsed as Record<string, unknown>;
          if (msg.namespace === NS_HEARTBEAT && parsed.type === 'PING') {
            send(CAST_RECEIVER, NS_HEARTBEAT, { type: 'PONG' });
            continue;
          }
          for (let i = waiters.length - 1; i >= 0; i--) {
            const w = waiters[i]!;
            let matched = false;
            try { matched = w.predicate(msg, parsed); } catch { matched = false; }
            if (matched) {
              waiters.splice(i, 1);
              clearTimeout(w.timer);
              w.resolve(parsed);
            }
          }
        }
      } catch (err) {
        clearTimeout(outerTimer);
        done(err instanceof Error ? err : new Error('Malformed Cast frame'));
      }
    });

    sock.on('secureConnect', async () => {
      try {
        send(CAST_RECEIVER, NS_CONNECTION, { type: 'CONNECT' });
        const result = await fn({ send, waitFor, nextReqId: () => reqId++ });
        clearTimeout(outerTimer);
        done(undefined, result);
      } catch (err) {
        clearTimeout(outerTimer);
        done(err);
      }
    });
  });
}

export class CastPlayerProvider implements PlayerProvider {
  readonly protocol = 'cast' as const;
  readonly label = 'Google Cast';
  private readonly sessions = new Map<string, CastSessionState>();
  private readonly allowLoopback: boolean;

  constructor(opts: SafeNetOptions = {}) {
    this.allowLoopback = Boolean(opts.allowLoopback);
  }

  async discover(timeoutMs = 1800): Promise<DiscoveredEndpoint[]> {
    const hits = await mdnsBrowse('_googlecast._tcp.local', timeoutMs);
    return hits.map((h) => {
      const id = h.txt.id || h.instanceName;
      const name = h.txt.fn || h.instanceName.replace(/\._googlecast\._tcp\.local\.?$/i, '');
      const model = h.txt.md || 'Google Cast Device';
      return {
        protocol: 'cast',
        endpointId: id,
        name,
        host: h.ip,
        port: h.port || 8009,
        udn: id,
        model,
        manufacturer: 'Google',
        capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'announce'],
        metadata: {
          castId: id,
          ...(h.txt.ca ? { ca: h.txt.ca } : {}),
        },
        lastSeenAt: new Date().toISOString(),
      };
    });
  }

  async probeEndpoint(host: string, port = 8009, name?: string): Promise<DiscoveredEndpoint | null> {
    return {
      protocol: 'cast',
      endpointId: `cast:${host}:${port}`,
      name: name?.trim() || `Google Cast (${host})`,
      host,
      port,
      model: 'Google Cast Device',
      manufacturer: 'Google',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'announce'],
      metadata: {},
      lastSeenAt: new Date().toISOString(),
    };
  }

  async playStream(ep: DiscoveredEndpoint, req: PlayStreamRequest): Promise<void> {
    await withCastSession(ep.host, ep.port || 8009, async ({ send, waitFor, nextReqId }) => {
      const launchId = nextReqId();
      const statusP = waitFor((m, d) =>
        m.namespace === NS_RECEIVER
        && (
          (d.type === 'RECEIVER_STATUS'
            && Array.isArray((d.status as { applications?: unknown[] } | undefined)?.applications)
            && ((d.status as { applications: Array<{ appId?: string }> }).applications.some((a) => a.appId === DEFAULT_MEDIA_RECEIVER_APP_ID)))
          || (CAST_ERROR_TYPES.has(String(d.type ?? '')) && d.requestId === launchId)
        ),
      );
      send(CAST_RECEIVER, NS_RECEIVER, { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER_APP_ID, requestId: launchId });
      const statusData = await statusP;
      if (CAST_ERROR_TYPES.has(String(statusData.type ?? ''))) {
        throw new Error(`Google Cast "${ep.name}" rejected launch (${String(statusData.type)})`);
      }
      const apps = ((statusData.status as { applications?: Array<{ appId?: string; transportId?: string }> })?.applications) ?? [];
      const app = apps.find((a) => a.appId === DEFAULT_MEDIA_RECEIVER_APP_ID);
      const transportId = app?.transportId;
      if (!transportId) throw new Error(`Google Cast "${ep.name}" did not return a media transportId`);

      send(transportId, NS_CONNECTION, { type: 'CONNECT' });
      const loadId = nextReqId();
      const mediaStatusP = waitFor((m, d) =>
        m.namespace === NS_MEDIA
        && (d.type === 'MEDIA_STATUS' || (CAST_ERROR_TYPES.has(String(d.type ?? '')) && d.requestId === loadId)),
      5000);
      send(transportId, NS_MEDIA, {
        type: 'LOAD',
        requestId: loadId,
        autoplay: true,
        currentTime: req.startSec && req.startSec > 0 ? req.startSec : 0,
        media: {
          contentId: req.streamUrl,
          contentType: req.contentType,
          streamType: 'BUFFERED',
          duration: req.track.durationMs ? req.track.durationMs / 1000 : undefined,
          metadata: {
            metadataType: 3, // MUSIC_TRACK
            title: req.track.title,
            artist: req.track.artist,
            albumName: req.track.album ?? undefined,
            images: req.track.coverUrl ? [{ url: req.track.coverUrl }] : undefined,
          },
        },
      });
      const mediaStatus = await mediaStatusP;
      if (CAST_ERROR_TYPES.has(String(mediaStatus.type ?? ''))) {
        throw new Error(`Google Cast "${ep.name}" failed to load media (${String(mediaStatus.reason ?? mediaStatus.type)})`);
      }
      const firstStatus = Array.isArray(mediaStatus.status) ? (mediaStatus.status[0] as { mediaSessionId?: number } | undefined) : undefined;
      this.sessions.set(ep.endpointId, {
        transportId,
        mediaSessionId: typeof firstStatus?.mediaSessionId === 'number' ? firstStatus.mediaSessionId : null,
      });
    }, 9000, { allowLoopback: this.allowLoopback });
  }

  private async sendMediaCommand(ep: DiscoveredEndpoint, payload: Record<string, unknown>): Promise<void> {
    await withCastSession(ep.host, ep.port || 8009, async ({ send, waitFor, nextReqId }) => {
      const refreshSession = async (): Promise<CastSessionState> => {
        const statusId = nextReqId();
        const recvP = waitFor((m, d) => m.namespace === NS_RECEIVER && d.type === 'RECEIVER_STATUS', 3000);
        send(CAST_RECEIVER, NS_RECEIVER, { type: 'GET_STATUS', requestId: statusId });
        const recv = await recvP;
        const apps = ((recv.status as { applications?: Array<{ transportId?: string }> })?.applications) ?? [];
        const transportId = apps[0]?.transportId ?? null;
        if (!transportId) {
          this.sessions.delete(ep.endpointId);
          throw new Error(`Google Cast "${ep.name}" has no active media application`);
        }
        send(transportId, NS_CONNECTION, { type: 'CONNECT' });
        const msId = nextReqId();
        const msP = waitFor((m, d) => m.namespace === NS_MEDIA && d.type === 'MEDIA_STATUS', 3000);
        send(transportId, NS_MEDIA, { type: 'GET_STATUS', requestId: msId });
        const ms = await msP;
        const first = Array.isArray(ms.status) ? (ms.status[0] as { mediaSessionId?: number } | undefined) : undefined;
        const next: CastSessionState = {
          transportId,
          mediaSessionId: typeof first?.mediaSessionId === 'number' ? first.mediaSessionId : null,
        };
        if (next.mediaSessionId == null) {
          this.sessions.delete(ep.endpointId);
          throw new Error(`Google Cast "${ep.name}" has no active media session`);
        }
        this.sessions.set(ep.endpointId, next);
        return next;
      };

      const dispatch = async (session: CastSessionState): Promise<Record<string, unknown>> => {
        send(session.transportId!, NS_CONNECTION, { type: 'CONNECT' });
        const cmdId = nextReqId();
        const ackP = waitFor((m, d) =>
          m.namespace === NS_MEDIA
          && (d.type === 'MEDIA_STATUS' || (CAST_ERROR_TYPES.has(String(d.type ?? '')) && d.requestId === cmdId)),
        3500);
        send(session.transportId!, NS_MEDIA, {
          ...payload,
          mediaSessionId: session.mediaSessionId,
          requestId: cmdId,
        });
        return ackP;
      };

      // Always refresh if no cached session; if cached session returns an invalid-session error,
      // invalidate cache, refresh active session once, and retry.
      let session = this.sessions.get(ep.endpointId);
      let usedCached = Boolean(session?.transportId && session.mediaSessionId != null);
      if (!usedCached) {
        session = await refreshSession();
      }
      let resp = await dispatch(session!);
      if (CAST_ERROR_TYPES.has(String(resp.type ?? '')) && usedCached) {
        this.sessions.delete(ep.endpointId);
        session = await refreshSession();
        resp = await dispatch(session);
      }
      if (CAST_ERROR_TYPES.has(String(resp.type ?? ''))) {
        throw new Error(`Google Cast "${ep.name}" rejected ${String(payload.type ?? 'command')} (${String(resp.reason ?? resp.type)})`);
      }
    }, 7000, { allowLoopback: this.allowLoopback });
  }

  async pause(ep: DiscoveredEndpoint): Promise<void> {
    await this.sendMediaCommand(ep, { type: 'PAUSE' });
  }

  async resume(ep: DiscoveredEndpoint): Promise<void> {
    await this.sendMediaCommand(ep, { type: 'PLAY' });
  }

  async stop(ep: DiscoveredEndpoint): Promise<void> {
    await this.sendMediaCommand(ep, { type: 'STOP' });
    this.sessions.delete(ep.endpointId);
  }

  async seek(ep: DiscoveredEndpoint, sec: number): Promise<void> {
    await this.sendMediaCommand(ep, { type: 'SEEK', currentTime: Math.max(0, sec) });
  }

  async setVolume(ep: DiscoveredEndpoint, volume: number): Promise<void> {
    const level = Math.max(0, Math.min(1, volume));
    await withCastSession(ep.host, ep.port || 8009, async ({ send, waitFor, nextReqId }) => {
      const rid = nextReqId();
      const ack = waitFor((m, d) =>
        m.namespace === NS_RECEIVER
        && (d.type === 'RECEIVER_STATUS' || (CAST_ERROR_TYPES.has(String(d.type ?? '')) && d.requestId === rid)),
      3000);
      send(CAST_RECEIVER, NS_RECEIVER, { type: 'SET_VOLUME', volume: { level }, requestId: rid });
      const res = await ack;
      if (CAST_ERROR_TYPES.has(String(res.type ?? ''))) {
        throw new Error(`Google Cast "${ep.name}" rejected volume change (${String(res.type)})`);
      }
    }, 7000, { allowLoopback: this.allowLoopback });
  }

  async setMute(ep: DiscoveredEndpoint, muted: boolean): Promise<void> {
    await withCastSession(ep.host, ep.port || 8009, async ({ send, waitFor, nextReqId }) => {
      const rid = nextReqId();
      const ack = waitFor((m, d) =>
        m.namespace === NS_RECEIVER
        && (d.type === 'RECEIVER_STATUS' || (CAST_ERROR_TYPES.has(String(d.type ?? '')) && d.requestId === rid)),
      3000);
      send(CAST_RECEIVER, NS_RECEIVER, { type: 'SET_VOLUME', volume: { muted }, requestId: rid });
      const res = await ack;
      if (CAST_ERROR_TYPES.has(String(res.type ?? ''))) {
        throw new Error(`Google Cast "${ep.name}" rejected mute change (${String(res.type)})`);
      }
    }, 7000, { allowLoopback: this.allowLoopback });
  }
}
