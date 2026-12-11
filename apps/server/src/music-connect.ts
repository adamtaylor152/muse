// Milestone 4A — Muse Connect (Session Handoff & Remote Control), Multi-Room Hardware Players
// (Sonos S1/S2 + grouping, Google Cast, DLNA/UPnP, Local Server DAC / Jukebox),
// Scoped Hardware Audio Stream Pipeline, and Muse Jam Collaborative LAN Queues.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { extname } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import {
  CastPlayerProvider,
  DlnaPlayerProvider,
  JukeboxPlayerProvider,
  PlayerManager,
  SonosPlayerProvider,
  type PlayerProtocol,
  type QueueTrack,
} from '@muse/players';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';
import { publish } from './jobs.ts';
import { AUDIO_MIME } from './music.ts';
import { streamAudioWithProfile, type TranscodeFormat } from './music-audio.ts';

const JAM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STREAM_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const HOST_RE = /^[a-zA-Z0-9._:\-\[\]]{1,253}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type HardwareStreamToken = {
  token: string;
  fileId: string;
  playerId: string;
  format?: TranscodeFormat;
  bitrate?: number;
  expiresAt: number;
};

type JamRow = {
  id: string;
  code: string;
  host_user_id: string;
  host_name: string;
  target_player_id: string | null;
  title: string;
  queue: QueueTrack[];
  queue_index: number;
  playing: boolean;
  position_sec: number;
  allow_guest_control: boolean;
  participants: Array<{ id: string; name: string; joinedAt: string }>;
  created_at: string;
  updated_at: string;
  expires_at: string;
};

function generateJamCode(): string {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += JAM_ALPHABET[bytes[i]! % JAM_ALPHABET.length]!;
  }
  return code;
}

/** Resolves a LAN-reachable HTTP base URL for hardware speakers (Sonos/Cast/DLNA) to pull audio from Muse. */
export function resolveLanBaseUrl(req: FastifyRequest): string {
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() || 'http';
  const reqHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host || '';
  if (reqHost && !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(reqHost)) {
    return `${proto}://${reqHost}`;
  }
  const portMatch = /:(\d+)$/.exec(reqHost);
  const port = portMatch?.[1] || process.env.PORT || '4000';
  const ifaces = networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return `http://${addr.address}:${port}`;
      }
    }
  }
  return `http://127.0.0.1:${port}`;
}

let cachedFfplayBin: string | null | undefined;
function detectFfplayBinary(): string | null {
  if (cachedFfplayBin !== undefined) return cachedFfplayBin;
  const candidate = resolveBin('ffplay');
  try {
    const check = spawnSync(candidate, ['-version'], { stdio: 'ignore', timeout: 2000 });
    cachedFfplayBin = check.status === 0 ? candidate : null;
  } catch {
    cachedFfplayBin = null;
  }
  return cachedFfplayBin;
}

function serializeJam(row: JamRow) {
  return {
    id: row.id,
    code: row.code,
    hostUserId: row.host_user_id,
    hostName: row.host_name,
    targetPlayerId: row.target_player_id,
    title: row.title,
    queue: Array.isArray(row.queue) ? row.queue : [],
    queueIndex: row.queue_index,
    playing: row.playing,
    positionSec: row.position_sec,
    allowGuestControl: row.allow_guest_control,
    participants: Array.isArray(row.participants) ? row.participants : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

export function musicConnectRoutes(app: FastifyInstance, { db }: { db: pg.Pool }) {
  const connectOwners = new Map<string, string>(); // clientId -> ownerKey
  const streamTokens = new Map<string, HardwareStreamToken>();
  let configLoaded = false;

  const manager = new PlayerManager({
    onChanged: () => {
      publish('music-connect', { kind: 'players-updated' });
    },
  });

  manager.registerProvider(new SonosPlayerProvider());
  manager.registerProvider(new CastPlayerProvider());
  manager.registerProvider(new DlnaPlayerProvider());
  manager.registerProvider(new JukeboxPlayerProvider({
    resolveFfplay: detectFfplayBinary,
  }));

  async function ensureConfigLoaded() {
    if (configLoaded) return;
    configLoaded = true;
    try {
      const { rows } = await db.query<{
        id: string;
        kind: string;
        player_id: string | null;
        protocol: PlayerProtocol;
        name: string;
        host: string | null;
        port: number | null;
        preferred_protocol: PlayerProtocol | null;
        enabled: boolean;
      }>(`select id, kind, player_id, protocol, name, host, port, preferred_protocol, enabled from music_player_config`);

      const statics = [];
      for (const r of rows) {
        if (r.kind === 'override' && r.player_id) {
          manager.setOverride(r.player_id, {
            customName: r.name,
            preferredProtocol: r.preferred_protocol,
            enabled: r.enabled,
          });
        } else if (r.kind === 'static' && r.host) {
          const ep = await manager.probeStatic(r.protocol, r.host, r.port ?? undefined, r.name, r.id);
          statics.push(ep);
        }
      }
      if (statics.length) manager.setStaticEndpoints(statics);
    } catch { /* table may not exist in minimal tests before migrate */ }
  }

  function pruneExpiredTokens() {
    const now = Date.now();
    for (const [k, v] of streamTokens.entries()) {
      if (v.expiresAt <= now) streamTokens.delete(k);
    }
  }

  function mintHardwareStreamToken(opts: {
    fileId: string;
    playerId: string;
    filePath: string;
    protocol: PlayerProtocol;
  }): { token: string; ext: string; contentType: string } {
    pruneExpiredTokens();
    // Revoke older tokens for this player so only active playback tokens remain valid.
    for (const [k, v] of streamTokens.entries()) {
      if (v.playerId === opts.playerId) streamTokens.delete(k);
    }
    const rawExt = extname(opts.filePath).toLowerCase();
    const rawMime = AUDIO_MIME[rawExt] ?? 'audio/mpeg';
    // Transcode uncommon formats (e.g. opus/ogg) to MP3 for Sonos/DLNA compatibility; pass FLAC/MP3/AAC directly!
    const needsCompatMp3 = (opts.protocol === 'sonos' || opts.protocol === 'dlna')
      && !['.flac', '.mp3', '.m4a', '.aac', '.wav'].includes(rawExt);
    const token = randomBytes(32).toString('hex');
    streamTokens.set(token, {
      token,
      fileId: opts.fileId,
      playerId: opts.playerId,
      format: needsCompatMp3 ? 'mp3' : undefined,
      bitrate: needsCompatMp3 ? 320 : undefined,
      expiresAt: Date.now() + STREAM_TOKEN_TTL_MS,
    });
    return {
      token,
      ext: needsCompatMp3 ? 'mp3' : (rawExt.replace(/^\./, '') || 'mp3'),
      contentType: needsCompatMp3 ? 'audio/mpeg' : rawMime,
    };
  }

  function visiblePlayersFor(req: FastifyRequest) {
    const viewerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    return manager.listPlayers().filter((p) => {
      if (p.primaryProtocol !== 'connect') return true;
      const clientId = p.id.replace(/^connect:/, '');
      const owner = connectOwners.get(clientId);
      return !owner || owner === 'local' || owner === viewerKey || isAdmin;
    });
  }

  async function canControlConnectPlayer(req: FastifyRequest, clientId: string): Promise<boolean> {
    const viewerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const owner = connectOwners.get(clientId);
    if (!owner || owner === 'local' || owner === viewerKey || isAdmin) return true;
    // Allow Jam participants to control a Connect device if it is the target of an open Jam room with guest control enabled.
    const { rows } = await db.query<{ id: string }>(
      `select id from music_jam_session
        where target_player_id = $1 and allow_guest_control = true and expires_at > now()
        limit 1`,
      [`connect:${clientId}`],
    );
    return rows.length > 0;
  }

  async function startHardwareTrack(
    req: FastifyRequest,
    playerId: string,
    track: QueueTrack,
    startSec = 0,
    queueState?: { queue: QueueTrack[]; queueIndex: number },
  ) {
    if (!track.fileId || !UUID_RE.test(track.fileId)) {
      throw new Error('Hardware speakers require an owned local track with a valid fileId');
    }
    const { rows: [fileRow] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
      [track.fileId],
    );
    if (!fileRow) throw new Error('Audio file not found in library');
    const player = manager.getPlayer(playerId);
    if (!player) throw new Error('Player not found');
    const minted = mintHardwareStreamToken({
      fileId: fileRow.id,
      playerId,
      filePath: fileRow.path,
      protocol: player.primaryProtocol,
    });
    const baseUrl = player.primaryProtocol === 'jukebox'
      ? `http://127.0.0.1:${(req.socket.localPort || process.env.PORT || '4000')}`
      : resolveLanBaseUrl(req);
    const streamUrl = `${baseUrl}/api/music/players/stream/${minted.token}.${minted.ext}`;
    await manager.playStream(
      playerId,
      {
        streamUrl,
        contentType: minted.contentType,
        track,
        startSec,
        volume: player.volume,
      },
      queueState,
    );
  }

  // ---------- 1. Muse Connect Client Registration ----------
  app.post<{
    Body: {
      clientId: string;
      name: string;
      deviceType?: string;
      state?: 'idle' | 'playing' | 'paused' | 'buffering';
      volume?: number;
      muted?: boolean;
      currentTrack?: QueueTrack | null;
      positionSec?: number;
      durationSec?: number;
      queue?: QueueTrack[];
      queueIndex?: number;
    };
  }>('/api/music/connect/register', {
    schema: {
      body: {
        type: 'object',
        required: ['clientId', 'name'],
        additionalProperties: false,
        properties: {
          clientId: { type: 'string', minLength: 4, maxLength: 80, pattern: '^[a-zA-Z0-9_-]+$' },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          deviceType: { type: 'string', maxLength: 60 },
          state: { enum: ['idle', 'playing', 'paused', 'buffering'] },
          volume: { type: 'number', minimum: 0, maximum: 1 },
          muted: { type: 'boolean' },
          currentTrack: { type: ['object', 'null'] },
          positionSec: { type: 'number', minimum: 0 },
          durationSec: { type: 'number', minimum: 0 },
          queue: { type: 'array', maxItems: 250 },
          queueIndex: { type: 'integer', minimum: 0 },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    const ownerKey = req.user?.id ?? 'local';
    const existingOwner = connectOwners.get(req.body.clientId);
    if (existingOwner && existingOwner !== 'local' && existingOwner !== ownerKey && req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Client ID belongs to another user session' });
    }
    connectOwners.set(req.body.clientId, ownerKey);
    manager.upsertConnectClient({
      clientId: req.body.clientId,
      name: req.body.name.trim(),
      host: req.ip || '127.0.0.1',
      deviceType: req.body.deviceType,
      state: req.body.state ?? 'idle',
      volume: req.body.volume ?? 1,
      muted: Boolean(req.body.muted),
      currentTrack: req.body.currentTrack ?? null,
      positionSec: req.body.positionSec ?? 0,
      durationSec: req.body.durationSec ?? 0,
      queue: Array.isArray(req.body.queue) ? req.body.queue : [],
      queueIndex: req.body.queueIndex ?? 0,
    });
    return { ok: true, playerId: `connect:${req.body.clientId}` };
  });

  app.delete<{ Params: { clientId: string } }>('/api/music/connect/:clientId', {
    schema: { params: { type: 'object', properties: { clientId: { type: 'string', minLength: 4, maxLength: 80, pattern: '^[a-zA-Z0-9_-]+$' } } } },
  }, async (req, reply) => {
    const ownerKey = req.user?.id ?? 'local';
    const existingOwner = connectOwners.get(req.params.clientId);
    if (existingOwner && existingOwner !== 'local' && existingOwner !== ownerKey && req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Not allowed to unregister another user’s device' });
    }
    connectOwners.delete(req.params.clientId);
    manager.removeConnectClient(req.params.clientId);
    return { ok: true };
  });

  // ---------- 2. Multi-Room Players Listing, Discovery, Config & Unified Commands ----------
  app.get('/api/music/players', async (req) => {
    await ensureConfigLoaded();
    return {
      players: visiblePlayersFor(req),
      protocols: manager.listProtocols(),
    };
  });

  app.post<{ Body?: { timeoutMs?: number } }>('/api/music/players/discover', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: { timeoutMs: { type: 'integer', minimum: 400, maximum: 5000 } },
      },
    },
  }, async (req) => {
    await ensureConfigLoaded();
    await manager.discoverAll(req.body?.timeoutMs ?? 1800);
    return {
      players: visiblePlayersFor(req),
      protocols: manager.listProtocols(),
    };
  });

  app.post<{
    Body: { protocol: 'sonos' | 'cast' | 'dlna'; name: string; host: string; port?: number };
  }>('/api/music/players/static', {
    schema: {
      body: {
        type: 'object',
        required: ['protocol', 'name', 'host'],
        additionalProperties: false,
        properties: {
          protocol: { enum: ['sonos', 'cast', 'dlna'] },
          name: { type: 'string', minLength: 1, maxLength: 120 },
          host: { type: 'string', minLength: 1, maxLength: 253 },
          port: { type: 'integer', minimum: 1, maximum: 65535 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can configure static speakers' });
    }
    await ensureConfigLoaded();
    const host = req.body.host.trim();
    if (!HOST_RE.test(host)) {
      return reply.code(400).send({ error: 'Invalid host or IP address' });
    }
    const defaultPort = req.body.protocol === 'cast' ? 8009 : 1400;
    const port = req.body.port ?? defaultPort;
    const { rows: [row] } = await db.query<{ id: string }>(
      `insert into music_player_config (kind, protocol, name, host, port)
       values ('static', $1, $2, $3, $4) returning id`,
      [req.body.protocol, req.body.name.trim(), host, port],
    );
    const ep = await manager.probeStatic(req.body.protocol, host, port, req.body.name.trim(), row!.id);
    manager.upsertStaticEndpoint(ep);
    return reply.code(201).send({ id: row!.id, players: visiblePlayersFor(req) });
  });

  app.delete<{ Params: { id: string } }>('/api/music/players/static/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can remove static speakers' });
    }
    await ensureConfigLoaded();
    const res = await db.query(`delete from music_player_config where id = $1 and kind = 'static'`, [req.params.id]);
    if (!res.rowCount) return reply.code(404).send({ error: 'Static speaker not found' });
    manager.removeStaticEndpoint(req.params.id);
    return { ok: true, players: visiblePlayersFor(req) };
  });

  app.patch<{
    Params: { id: string };
    Body: { customName?: string; preferredProtocol?: PlayerProtocol | null; enabled?: boolean };
  }>('/api/music/players/:id/config', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 120 } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          customName: { type: 'string', minLength: 1, maxLength: 120 },
          preferredProtocol: { type: ['string', 'null'], maxLength: 32 },
          enabled: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can configure speakers' });
    }
    await ensureConfigLoaded();
    const player = manager.getPlayer(req.params.id);
    if (!player) return reply.code(404).send({ error: 'Player not found' });
    const name = req.body.customName?.trim() || player.name;
    const preferred = req.body.preferredProtocol ?? null;
    const enabled = req.body.enabled ?? true;
    await db.query(
      `insert into music_player_config (kind, player_id, protocol, name, preferred_protocol, enabled, updated_at)
       values ('override', $1, $2, $3, $4, $5, now())
       on conflict (player_id) where kind = 'override' and player_id is not null do update set
         name = excluded.name,
         preferred_protocol = excluded.preferred_protocol,
         enabled = excluded.enabled,
         updated_at = now()`,
      [req.params.id, player.primaryProtocol, name, preferred, enabled],
    );
    manager.setOverride(req.params.id, { customName: name, preferredProtocol: preferred, enabled });
    return { ok: true, players: visiblePlayersFor(req) };
  });

  app.post<{
    Params: { id: string };
    Body: {
      action: 'play' | 'pause' | 'resume' | 'stop' | 'next' | 'prev' | 'seek' | 'volume' | 'mute' | 'transfer' | 'group' | 'ungroup';
      queue?: QueueTrack[];
      queueIndex?: number;
      positionSec?: number;
      volume?: number;
      muted?: boolean;
      coordinatorId?: string;
    };
  }>('/api/music/players/:id/command', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 120 } } },
      body: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { enum: ['play', 'pause', 'resume', 'stop', 'next', 'prev', 'seek', 'volume', 'mute', 'transfer', 'group', 'ungroup'] },
          queue: { type: 'array', maxItems: 250 },
          queueIndex: { type: 'integer', minimum: 0 },
          positionSec: { type: 'number', minimum: 0 },
          volume: { type: 'number', minimum: 0, maximum: 1 },
          muted: { type: 'boolean' },
          coordinatorId: { type: 'string', minLength: 2, maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    const player = manager.getPlayer(req.params.id);
    if (!player) return reply.code(404).send({ error: 'Player not found' });

    // 1. Muse Connect remote command / session handoff -> push via SSE to target browser/desktop/mobile device!
    if (player.primaryProtocol === 'connect') {
      const clientId = player.id.replace(/^connect:/, '');
      if (!(await canControlConnectPlayer(req, clientId))) {
        return reply.code(403).send({ error: 'Not allowed to control another user’s private device' });
      }
      const ownerKey = connectOwners.get(clientId) ?? 'local';
      publish('music-connect', {
        kind: 'command',
        targetClientId: clientId,
        ownerKey,
        command: req.body,
        fromUser: req.user?.username ?? 'Muse',
      });
      return { ok: true, routed: 'connect' };
    }

    // 2. Hardware speaker control (Sonos / Google Cast / DLNA / Local Server DAC Jukebox)
    try {
      const { action } = req.body;
      if (action === 'play' || action === 'transfer') {
        const queue = req.body.queue?.length ? req.body.queue : player.queue;
        const idx = Math.max(0, Math.min(queue.length - 1, req.body.queueIndex ?? player.queueIndex ?? 0));
        const track = queue[idx];
        if (!track) return reply.code(400).send({ error: 'No track in queue to play' });
        await startHardwareTrack(req, player.id, track, req.body.positionSec ?? 0, { queue, queueIndex: idx });
      } else if (action === 'pause') {
        await manager.pause(player.id);
      } else if (action === 'resume') {
        await manager.resume(player.id);
      } else if (action === 'stop') {
        for (const [k, v] of streamTokens.entries()) {
          if (v.playerId === player.id) streamTokens.delete(k);
        }
        await manager.stop(player.id);
      } else if (action === 'next') {
        const nextIdx = player.queueIndex + 1;
        const track = player.queue[nextIdx];
        if (!track) return reply.code(400).send({ error: 'Already at the end of the queue' });
        await startHardwareTrack(req, player.id, track, 0, { queue: player.queue, queueIndex: nextIdx });
      } else if (action === 'prev') {
        const prevIdx = Math.max(0, player.queueIndex - 1);
        const track = player.queue[prevIdx];
        if (!track) return reply.code(400).send({ error: 'No previous track in queue' });
        await startHardwareTrack(req, player.id, track, 0, { queue: player.queue, queueIndex: prevIdx });
      } else if (action === 'seek') {
        await manager.seek(player.id, req.body.positionSec ?? 0);
      } else if (action === 'volume') {
        if (typeof req.body.volume !== 'number') return reply.code(400).send({ error: 'volume (0..1) is required' });
        await manager.setVolume(player.id, req.body.volume);
      } else if (action === 'mute') {
        await manager.setMute(player.id, Boolean(req.body.muted));
      } else if (action === 'group') {
        if (!req.body.coordinatorId) return reply.code(400).send({ error: 'coordinatorId is required to group speakers' });
        await manager.joinGroup(player.id, req.body.coordinatorId);
      } else if (action === 'ungroup') {
        await manager.leaveGroup(player.id);
      }
      return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id) };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  // ---------- 3. Scoped Capability Hardware Stream Endpoint (cookie-free for Sonos / Cast / DLNA) ----------
  app.get<{ Params: { token: string } }>('/api/music/players/stream/:token', async (req, reply) => {
    pruneExpiredTokens();
    const raw = req.params.token.split('.')[0] ?? '';
    const entry = streamTokens.get(raw);
    if (!entry || entry.expiresAt <= Date.now()) {
      return reply.code(404).send({ error: 'Stream token expired or invalid' });
    }
    const { rows: [fRow] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'`,
      [entry.fileId],
    );
    if (!fRow) return reply.code(404).send({ error: 'Audio file not found' });
    return streamAudioWithProfile(req, reply, fRow, {
      format: entry.format,
      bitrate: entry.bitrate,
    });
  });

  // ---------- 4. Muse Jam — LAN QR Collaborative Live Queues ----------
  app.get('/api/music/jam', async () => {
    const { rows } = await db.query<JamRow>(
      `select * from music_jam_session where expires_at > now() order by updated_at desc limit 20`,
    );
    return { sessions: rows.map(serializeJam) };
  });

  app.post<{
    Body: {
      title?: string;
      targetPlayerId?: string | null;
      queue?: QueueTrack[];
      queueIndex?: number;
      playing?: boolean;
      positionSec?: number;
      allowGuestControl?: boolean;
    };
  }>('/api/music/jam', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 120 },
          targetPlayerId: { type: ['string', 'null'], maxLength: 120 },
          queue: { type: 'array', maxItems: 250 },
          queueIndex: { type: 'integer', minimum: 0 },
          playing: { type: 'boolean' },
          positionSec: { type: 'number', minimum: 0 },
          allowGuestControl: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    const hostId = req.user?.id ?? 'local';
    const hostName = req.user?.username ?? 'Muse Host';
    const title = req.body.title?.trim() || `${hostName}’s Jam`;
    const code = generateJamCode();
    const participants = [{ id: hostId, name: hostName, joinedAt: new Date().toISOString() }];
    const queue = Array.isArray(req.body.queue) ? req.body.queue : [];
    const queueIndex = Math.max(0, Math.min(Math.max(0, queue.length - 1), req.body.queueIndex ?? 0));

    const { rows: [row] } = await db.query<JamRow>(
      `insert into music_jam_session (
         code, host_user_id, host_name, target_player_id, title,
         queue, queue_index, playing, position_sec, allow_guest_control, participants
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb)
       returning *`,
      [
        code, hostId, hostName, req.body.targetPlayerId ?? null, title,
        JSON.stringify(queue), queueIndex, Boolean(req.body.playing), req.body.positionSec ?? 0,
        req.body.allowGuestControl ?? true, JSON.stringify(participants),
      ],
    );
    const jam = serializeJam(row!);
    publish('music-jam', { kind: 'created', code: jam.code, jam });
    return reply.code(201).send(jam);
  });

  app.get<{ Params: { code: string } }>('/api/music/jam/:code', {
    schema: { params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } } },
  }, async (req, reply) => {
    const code = req.params.code.trim().toUpperCase();
    const { rows: [row] } = await db.query<JamRow>(
      `select * from music_jam_session where code = $1 and expires_at > now()`,
      [code],
    );
    if (!row) return reply.code(404).send({ error: 'Jam session not found or expired' });

    const uid = req.user?.id ?? 'local';
    const uname = req.user?.username ?? 'Guest';
    const participants = Array.isArray(row.participants) ? [...row.participants] : [];
    if (!participants.some((p) => p.id === uid)) {
      participants.push({ id: uid, name: uname, joinedAt: new Date().toISOString() });
      const { rows: [updated] } = await db.query<JamRow>(
        `update music_jam_session set participants = $2::jsonb, updated_at = now() where id = $1 returning *`,
        [row.id, JSON.stringify(participants)],
      );
      const jam = serializeJam(updated ?? row);
      publish('music-jam', { kind: 'updated', code: jam.code, jam });
      return jam;
    }
    return serializeJam(row);
  });

  app.post<{
    Params: { code: string };
    Body: {
      op: 'add' | 'playNext' | 'remove' | 'jump';
      track?: QueueTrack;
      index?: number;
    };
  }>('/api/music/jam/:code/queue', {
    schema: {
      params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } },
      body: {
        type: 'object',
        required: ['op'],
        additionalProperties: false,
        properties: {
          op: { enum: ['add', 'playNext', 'remove', 'jump'] },
          track: { type: 'object' },
          index: { type: 'integer', minimum: 0 },
        },
      },
    },
  }, async (req, reply) => {
    const code = req.params.code.trim().toUpperCase();
    const { rows: [row] } = await db.query<JamRow>(
      `select * from music_jam_session where code = $1 and expires_at > now()`,
      [code],
    );
    if (!row) return reply.code(404).send({ error: 'Jam session not found or expired' });

    const uid = req.user?.id ?? 'local';
    const isHostOrAdmin = uid === row.host_user_id || !req.user || can(req.user, 'admin');
    if ((req.body.op === 'remove' || req.body.op === 'jump') && !isHostOrAdmin && !row.allow_guest_control) {
      return reply.code(403).send({ error: 'Only the Jam host can remove or jump tracks' });
    }

    const queue = Array.isArray(row.queue) ? [...row.queue] : [];
    let queueIndex = row.queue_index;

    if (req.body.op === 'add' || req.body.op === 'playNext') {
      const t = req.body.track;
      if (!t || typeof t.title !== 'string' || typeof t.artist !== 'string') {
        return reply.code(400).send({ error: 'A valid track with title and artist is required' });
      }
      const cleanTrack: QueueTrack = {
        key: t.key || `jam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        fileId: t.fileId ?? null,
        title: t.title.slice(0, 240),
        artist: t.artist.slice(0, 240),
        album: t.album ? t.album.slice(0, 240) : null,
        coverUrl: t.coverUrl ?? null,
        durationMs: typeof t.durationMs === 'number' ? t.durationMs : null,
      };
      if (req.body.op === 'playNext' && queue.length > 0) {
        queue.splice(Math.min(queue.length, queueIndex + 1), 0, cleanTrack);
      } else {
        queue.push(cleanTrack);
      }
    } else if (req.body.op === 'remove') {
      const idx = req.body.index;
      if (idx == null || idx < 0 || idx >= queue.length) return reply.code(400).send({ error: 'Invalid queue index' });
      queue.splice(idx, 1);
      if (idx < queueIndex) queueIndex = Math.max(0, queueIndex - 1);
      else if (queueIndex >= queue.length) queueIndex = Math.max(0, queue.length - 1);
    } else if (req.body.op === 'jump') {
      const idx = req.body.index;
      if (idx == null || idx < 0 || idx >= queue.length) return reply.code(400).send({ error: 'Invalid queue index' });
      queueIndex = idx;
    }

    const { rows: [updated] } = await db.query<JamRow>(
      `update music_jam_session set queue = $2::jsonb, queue_index = $3, updated_at = now() where id = $1 returning *`,
      [row.id, JSON.stringify(queue.slice(0, 250)), queueIndex],
    );
    const jam = serializeJam(updated!);
    publish('music-jam', { kind: 'queue', code: jam.code, op: req.body.op, by: req.user?.username ?? 'Guest', jam });
    return jam;
  });

  app.post<{
    Params: { code: string };
    Body: { action: 'play' | 'pause' | 'next' | 'prev' | 'seek'; positionSec?: number; queueIndex?: number };
  }>('/api/music/jam/:code/control', {
    schema: {
      params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } },
      body: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { enum: ['play', 'pause', 'next', 'prev', 'seek'] },
          positionSec: { type: 'number', minimum: 0 },
          queueIndex: { type: 'integer', minimum: 0 },
        },
      },
    },
  }, async (req, reply) => {
    const code = req.params.code.trim().toUpperCase();
    const { rows: [row] } = await db.query<JamRow>(
      `select * from music_jam_session where code = $1 and expires_at > now()`,
      [code],
    );
    if (!row) return reply.code(404).send({ error: 'Jam session not found or expired' });

    const uid = req.user?.id ?? 'local';
    const isHostOrAdmin = uid === row.host_user_id || !req.user || can(req.user, 'admin');
    if (!isHostOrAdmin && !row.allow_guest_control) {
      return reply.code(403).send({ error: 'Guest playback control is disabled for this Jam' });
    }

    const queue = Array.isArray(row.queue) ? row.queue : [];
    let playing = row.playing;
    let queueIndex = row.queue_index;
    let positionSec = row.position_sec;

    if (req.body.action === 'play') {
      playing = true;
      if (typeof req.body.queueIndex === 'number' && req.body.queueIndex < queue.length) {
        queueIndex = req.body.queueIndex;
        positionSec = 0;
      }
    } else if (req.body.action === 'pause') {
      playing = false;
    } else if (req.body.action === 'next' && queueIndex + 1 < queue.length) {
      queueIndex += 1;
      positionSec = 0;
      playing = true;
    } else if (req.body.action === 'prev' && queueIndex > 0) {
      queueIndex -= 1;
      positionSec = 0;
      playing = true;
    } else if (req.body.action === 'seek' && typeof req.body.positionSec === 'number') {
      positionSec = req.body.positionSec;
    }

    const { rows: [updated] } = await db.query<JamRow>(
      `update music_jam_session
          set playing = $2, queue_index = $3, position_sec = $4, updated_at = now()
        where id = $1 returning *`,
      [row.id, playing, queueIndex, positionSec],
    );
    const jam = serializeJam(updated!);
    // Forward Jam playback control directly to bound hardware speakers (Sonos/Cast/DLNA/Jukebox).
    if (jam.targetPlayerId && !jam.targetPlayerId.startsWith('connect:')) {
      await ensureConfigLoaded();
      const target = manager.getPlayer(jam.targetPlayerId);
      if (target) {
        try {
          if (req.body.action === 'pause') {
            await manager.pause(target.id);
          } else if (req.body.action === 'seek') {
            await manager.seek(target.id, positionSec);
          } else {
            const tr = jam.queue[jam.queueIndex];
            if (tr?.fileId) {
              await startHardwareTrack(req, target.id, tr, positionSec, { queue: jam.queue, queueIndex: jam.queueIndex });
            }
          }
        } catch { /* keep Jam state updated even if speaker momentarily unreachable */ }
      }
    }
    publish('music-jam', { kind: 'control', code: jam.code, action: req.body.action, by: req.user?.username ?? 'Guest', jam });
    return jam;
  });

  app.delete<{ Params: { code: string } }>('/api/music/jam/:code', {
    schema: { params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } } },
  }, async (req, reply) => {
    const code = req.params.code.trim().toUpperCase();
    const { rows: [row] } = await db.query<JamRow>(
      `select * from music_jam_session where code = $1`,
      [code],
    );
    if (!row) return reply.code(404).send({ error: 'Jam session not found' });
    const uid = req.user?.id ?? 'local';
    if (uid !== row.host_user_id && req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only the Jam host can end this session' });
    }
    await db.query(`delete from music_jam_session where id = $1`, [row.id]);
    publish('music-jam', { kind: 'ended', code });
    return { ok: true };
  });
}
