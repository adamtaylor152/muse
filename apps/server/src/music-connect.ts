// Milestone 4A — Muse Connect (Session Handoff & Remote Control), Multi-Room Hardware Players
// (Sonos S1/S2 + grouping, Google Cast, DLNA/UPnP, Local Server DAC / Jukebox),
// Scoped Hardware Audio Stream Pipeline, and Muse Jam Collaborative LAN Queues.
import { playbackRefusal, policyOf } from './playback-policy.ts';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import {
  AirPlayPlayerProvider,
  assertSafeSpeakerUrl,
  BluOsPlayerProvider,
  CastPlayerProvider,
  DlnaPlayerProvider,
  HeosPlayerProvider,
  HomeAssistantPlayerProvider,
  JukeboxPlayerProvider,
  MpdPlayerProvider,
  MusicCastPlayerProvider,
  PlayerManager,
  SendspinPlayerProvider,
  SnapcastPlayerProvider,
  SonosPlayerProvider,
  SqueezelitePlayerProvider,
  WiiMPlayerProvider,
  type AnnouncePlaybackSnapshot,
  type GroupVolumeMode,
  type HomeAssistantConfig,
  type PlayerProtocol,
  type QueueTrack,
} from '@muse/players';
import { can } from './auth.ts';
import { resolveBin } from './bins.ts';
import { getSetting, publish, setSetting } from './jobs.ts';
import { AUDIO_MIME } from './music.ts';
import { sendAudioFileWithRange, streamAudioWithProfile, type TranscodeFormat } from './music-audio.ts';
import { relayRemoteAudioStream } from './music-radio.ts';
import { sealFields } from './secrets.ts';

const JAM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STREAM_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_JAM_QUEUE = 250;
const HOST_RE = /^[a-zA-Z0-9._:\-\[\]]{1,253}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type HardwareStreamToken = {
  token: string;
  fileId?: string;
  tempFilePath?: string;
  remoteRelayUrl?: string;
  allowedSubUrls?: Set<string>;
  contentType?: string;
  playerId: string;
  format?: TranscodeFormat;
  bitrate?: number;
  expiresAt: number;
};

/** Generates a pleasant two-tone 44.1kHz 16-bit mono WAV announcement chime with zero external dependencies. */
function buildChimeWavBuffer(): Buffer {
  const sampleRate = 44100;
  const durationSec = 1.1;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    // Two soft bell notes: A5 (880 Hz) then D6 (1174.66 Hz) with exponential decay
    const n1 = Math.sin(2 * Math.PI * 880 * t) * Math.exp(-5.5 * t) * (t < 0.01 ? t / 0.01 : 1);
    const t2 = t - 0.28;
    const n2 = t2 >= 0 ? Math.sin(2 * Math.PI * 1174.66 * t2) * Math.exp(-4.2 * t2) * (t2 < 0.01 ? t2 / 0.01 : 1) : 0;
    const sample = Math.max(-1, Math.min(1, (n1 + n2) * 0.45));
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buf;
}

function execFileAsync(bin: string, args: string[], timeoutMs = 8000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function synthesizeAnnouncementClip(opts: { text?: string; chime?: boolean }): Promise<{
  filePath: string;
  ext: string;
  contentType: string;
  durationSec: number;
}> {
  const id = randomBytes(10).toString('hex');
  const wavPath = join(tmpdir(), `muse-announce-${id}.wav`);

  if (opts.text?.trim()) {
    const cleanText = opts.text.trim().slice(0, 400);
    const estDuration = Math.max(2.5, Math.min(35, cleanText.split(/\s+/).length * 0.45 + 1.5));
    // Best-effort local OS TTS synthesis (macOS `say`, Linux `espeak-ng`/`espeak`).
    if (process.platform === 'darwin') {
      const aiffPath = join(tmpdir(), `muse-announce-${id}.aiff`);
      try {
        await execFileAsync('say', ['-o', aiffPath, '--', cleanText], 8000);
        try {
          const mp3Path = join(tmpdir(), `muse-announce-${id}.mp3`);
          await execFileAsync(resolveBin('ffmpeg'), ['-y', '-v', 'error', '-i', aiffPath, '-c:a', 'libmp3lame', '-b:a', '128k', mp3Path], 8000);
          await unlink(aiffPath).catch(() => undefined);
          return { filePath: mp3Path, ext: 'mp3', contentType: 'audio/mpeg', durationSec: estDuration };
        } catch {
          await execFileAsync(resolveBin('ffmpeg'), ['-y', '-v', 'error', '-i', aiffPath, wavPath], 8000);
          await unlink(aiffPath).catch(() => undefined);
          return { filePath: wavPath, ext: 'wav', contentType: 'audio/wav', durationSec: estDuration };
        }
      } catch {
        await unlink(aiffPath).catch(() => undefined);
      }
    } else if (process.platform === 'linux') {
      for (const bin of ['espeak-ng', 'espeak']) {
        try {
          await execFileAsync(bin, ['-w', wavPath, '--', cleanText], 8000);
          return { filePath: wavPath, ext: 'wav', contentType: 'audio/wav', durationSec: estDuration };
        } catch { /* try next */ }
      }
    }
    throw new Error('Speech synthesis is unavailable on this host — install espeak-ng, or send a chime or audioUrl');
  }

  // Chime-only synthesis: pure-Node pleasant two-tone WAV chime (always succeeds with zero external dependencies).
  await writeFile(wavPath, buildChimeWavBuffer());
  return { filePath: wavPath, ext: 'wav', contentType: 'audio/wav', durationSec: 2 };
}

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

type TargetDeliveryStatus = {
  attempted: boolean;
  ok: boolean;
  error?: string;
};

function generateJamCode(): string {
  const bytes = randomBytes(6);
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += JAM_ALPHABET[bytes[i]! % JAM_ALPHABET.length]!;
  }
  return code;
}

function normalizeConfiguredOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves a trusted, LAN-reachable HTTP(S) base URL for hardware speakers (Sonos/Cast/DLNA)
 * to pull audio from Muse without trusting arbitrary request Host / X-Forwarded-Host headers.
 * Priority:
 *   1. Operator-configured `MUSE_LAN_URL` or `MUSE_PUBLIC_URL`
 *   2. Reverse-proxy headers ONLY when `MUSE_TRUST_PROXY=1` is explicitly enabled
 *   3. Server's own non-internal LAN IPv4 address + listening port (or loopback fallback)
 */
export function resolveLanBaseUrl(req: FastifyRequest): string {
  const configured = normalizeConfiguredOrigin(process.env.MUSE_LAN_URL)
    ?? normalizeConfiguredOrigin(process.env.MUSE_PUBLIC_URL);
  if (configured) return configured;

  if (process.env.MUSE_TRUST_PROXY === '1') {
    const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
    const safeProto = proto === 'https' ? 'https' : 'http';
    const reqHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() || req.headers.host || '';
    if (reqHost && HOST_RE.test(reqHost) && !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(reqHost)) {
      const origin = normalizeConfiguredOrigin(`${safeProto}://${reqHost}`);
      if (origin) return origin;
    }
  }

  const port = String(req.socket?.localPort || process.env.PORT || '4000');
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
let ffplayProbeInFlight: Promise<string | null> | null = null;

/** Asynchronously probes `ffplay -version` with a deadline, sharing one in-flight promise across callers. */
function detectFfplayBinaryAsync(): Promise<string | null> {
  if (cachedFfplayBin !== undefined) return Promise.resolve(cachedFfplayBin);
  if (ffplayProbeInFlight) return ffplayProbeInFlight;
  const candidate = resolveBin('ffplay');
  ffplayProbeInFlight = new Promise<string | null>((resolve) => {
    execFile(candidate, ['-version'], { timeout: 2000 }, (err) => {
      cachedFfplayBin = err ? null : candidate;
      ffplayProbeInFlight = null;
      resolve(cachedFfplayBin);
    });
  });
  return ffplayProbeInFlight;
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

function validateTrackInput(raw: unknown): { ok: true; track: QueueTrack } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'A valid track object is required' };
  }
  const t = raw as Record<string, unknown>;
  if (typeof t.title !== 'string' || !t.title.trim()) {
    return { ok: false, error: 'Track title must be a non-empty string' };
  }
  if (typeof t.artist !== 'string' || !t.artist.trim()) {
    return { ok: false, error: 'Track artist must be a non-empty string' };
  }
  if (t.key !== undefined && typeof t.key !== 'string') {
    return { ok: false, error: 'Track key must be a string' };
  }
  if (t.fileId !== undefined && t.fileId !== null && (typeof t.fileId !== 'string' || (t.fileId !== '' && !UUID_RE.test(t.fileId)))) {
    return { ok: false, error: 'Track fileId must be a valid UUID or null' };
  }
  if (t.album !== undefined && t.album !== null && typeof t.album !== 'string') {
    return { ok: false, error: 'Track album must be a string or null' };
  }
  if (t.coverUrl !== undefined && t.coverUrl !== null && typeof t.coverUrl !== 'string') {
    return { ok: false, error: 'Track coverUrl must be a string or null' };
  }
  if (t.durationMs !== undefined && t.durationMs !== null && (typeof t.durationMs !== 'number' || !Number.isFinite(t.durationMs) || t.durationMs < 0)) {
    return { ok: false, error: 'Track durationMs must be a non-negative number or null' };
  }
  return {
    ok: true,
    track: {
      key: (typeof t.key === 'string' && t.key.trim() ? t.key.trim().slice(0, 160) : `jam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
      fileId: typeof t.fileId === 'string' && t.fileId ? t.fileId : null,
      title: t.title.trim().slice(0, 240),
      artist: t.artist.trim().slice(0, 240),
      album: typeof t.album === 'string' && t.album.trim() ? t.album.trim().slice(0, 240) : null,
      coverUrl: typeof t.coverUrl === 'string' && t.coverUrl.trim() ? t.coverUrl.trim().slice(0, 1024) : null,
      durationMs: typeof t.durationMs === 'number' ? t.durationMs : null,
    },
  };
}

export function musicConnectRoutes(
  app: FastifyInstance,
  { db, allowLoopbackSpeakers = false }: { db: pg.Pool; allowLoopbackSpeakers?: boolean },
) {
  const connectOwners = new Map<string, string>(); // clientId -> ownerKey
  const streamTokens = new Map<string, HardwareStreamToken>();
  const jukeboxSessionSeq = new Map<string, number>();
  let configLoaded = false;
  let configLoadPromise: Promise<void> | null = null;
  let jamEventSeq = 0;
  const nextJamSeq = () => ++jamEventSeq;

  const manager = new PlayerManager({
    onChanged: () => {
      publish('music-connect', { kind: 'players-updated' });
    },
  });

  const haProvider = new HomeAssistantPlayerProvider({
    allowLoopback: allowLoopbackSpeakers,
    getConfig: async () => (await getSetting<HomeAssistantConfig>(db, 'music.homeassistant')) ?? null,
  });

  manager.registerProvider(new SonosPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new SendspinPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new AirPlayPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new CastPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new SqueezelitePlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new SnapcastPlayerProvider({
    allowLoopback: allowLoopbackSpeakers,
    resolveFfmpeg: () => resolveBin('ffmpeg'),
  }));
  manager.registerProvider(new WiiMPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new HeosPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new BluOsPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new MusicCastPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new DlnaPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(new MpdPlayerProvider({ allowLoopback: allowLoopbackSpeakers }));
  manager.registerProvider(haProvider);
  manager.registerProvider(new JukeboxPlayerProvider({
    resolveFfplay: detectFfplayBinaryAsync,
    onTrackEnded: (endpointId) => {
      const playerId = `jukebox:${endpointId}`;
      const expectedSeq = jukeboxSessionSeq.get(playerId);
      if (expectedSeq !== undefined && manager.getCommandSequence(playerId) !== expectedSeq) {
        return;
      }
      revokePlayerTokens(playerId);
      manager.markTrackEnded(playerId, expectedSeq);
    },
  }));

  app.addHook('onClose', async () => {
    manager.dispose();
    for (const v of streamTokens.values()) {
      if (v.tempFilePath) await unlink(v.tempFilePath).catch(() => undefined);
    }
    streamTokens.clear();
  });

  async function ensureConfigLoaded(): Promise<void> {
    if (configLoaded) return;
    if (!configLoadPromise) {
      configLoadPromise = (async () => {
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
        configLoaded = true;
      })().catch((err) => {
        // Clear in-flight promise on failure so subsequent requests retry loading config.
        configLoadPromise = null;
        throw err;
      });
    }
    try {
      await configLoadPromise;
    } catch {
      /* table may not exist in minimal tests before migrate; next request will retry */
    }
  }

  function deleteStreamToken(tokenKey: string) {
    const entry = streamTokens.get(tokenKey);
    if (!entry) return;
    streamTokens.delete(tokenKey);
    if (entry.tempFilePath) void unlink(entry.tempFilePath).catch(() => undefined);
  }

  function revokePlayerTokens(playerId: string, exceptToken?: string) {
    for (const [k, v] of streamTokens.entries()) {
      if (v.playerId === playerId && k !== exceptToken) {
        deleteStreamToken(k);
      }
    }
  }

  function pruneExpiredTokens() {
    const now = Date.now();
    for (const [k, v] of streamTokens.entries()) {
      if (v.expiresAt <= now) {
        deleteStreamToken(k);
      }
    }
  }

  /**
   * Mints a provisional hardware stream token without revoking the currently playing token yet.
   * Call `commit()` once the hardware speaker accepts the new stream, or `rollback()` on failure
   * so an unreachable/rejected replacement never breaks the still-playing track.
   */
  function mintProvisionalStreamToken(opts: {
    fileId: string;
    playerId: string;
    filePath: string;
    protocol: PlayerProtocol;
    noConvert: boolean;
  }) {
    pruneExpiredTokens();
    const rawExt = extname(opts.filePath).toLowerCase();
    const rawMime = AUDIO_MIME[rawExt] ?? 'audio/mpeg';
    // Transcode uncommon formats (e.g. opus/ogg) to MP3 for Sonos/DLNA/AirPlay/HEOS/WiiM/MusicCast compatibility;
    // pass FLAC/MP3/AAC/WAV directly for lossless hi-res playback!
    // Someone who may not have files converted gets the file as it is, whether or not the speaker can play it.
    const needsCompatMp3 = !opts.noConvert && ['sonos', 'dlna', 'airplay', 'heos', 'wiim', 'musiccast'].includes(opts.protocol)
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
      commit: () => {
        revokePlayerTokens(opts.playerId, token);
      },
      rollback: () => {
        deleteStreamToken(token);
      },
    };
  }

  /**
   * Mints a loopback-relayed hardware stream token for remote URLs played by the local server
   * Jukebox (`ffplay`), so `ffplay` never follows untrusted external redirects or DNS rebinds directly.
   */
  function mintProvisionalRelayToken(opts: {
    remoteRelayUrl: string;
    playerId: string;
    ttlMs?: number;
  }) {
    pruneExpiredTokens();
    const token = randomBytes(32).toString('hex');
    streamTokens.set(token, {
      token,
      remoteRelayUrl: opts.remoteRelayUrl,
      playerId: opts.playerId,
      expiresAt: Date.now() + (opts.ttlMs ?? STREAM_TOKEN_TTL_MS),
    });
    return {
      token,
      commit: () => {
        revokePlayerTokens(opts.playerId, token);
      },
      rollback: () => {
        deleteStreamToken(token);
      },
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
    // Allow ONLY joined participants (or the host) of an active Jam with guest control enabled
    // that legitimately targets this Connect player.
    const { rows } = await db.query<{ id: string }>(
      `select id from music_jam_session
        where target_player_id = $1
          and allow_guest_control = true
          and expires_at > now()
          and (host_user_id = $2 or participants @> jsonb_build_array(jsonb_build_object('id', $2::text)))
        limit 1`,
      [`connect:${clientId}`, viewerKey],
    );
    return rows.length > 0;
  }

  async function startHardwareTrack(
    req: FastifyRequest,
    playerId: string,
    track: QueueTrack,
    startSec = 0,
    queueState?: { queue: QueueTrack[]; queueIndex: number },
    playOpts?: { expectedSeq?: number; pauseAfterStart?: boolean },
  ): Promise<boolean> {
    const player = manager.getPlayer(playerId);
    if (!player) throw new Error('Player not found');

    // Support direct Live Internet Radio streams on hardware speakers (SSRF-validated).
    if ((!track.fileId || !UUID_RE.test(track.fileId)) && typeof track.streamUrl === 'string' && track.streamUrl.trim()) {
      const safeRadio = await assertSafeSpeakerUrl(track.streamUrl.trim(), { allowLoopback: allowLoopbackSpeakers });
      if (player.primaryProtocol === 'jukebox') {
        // Relay remote radio streams through Muse's SSRF-safe loopback endpoint so `ffplay`
        // never follows untrusted external redirects or DNS rebinds directly.
        const minted = mintProvisionalRelayToken({ remoteRelayUrl: safeRadio.href, playerId });
        const baseUrl = `http://127.0.0.1:${(req.socket?.localPort || process.env.PORT || '4000')}`;
        const relayUrl = `${baseUrl}/api/music/players/stream/${minted.token}.audio`;
        try {
          const applied = await manager.playStream(
            playerId,
            {
              streamUrl: relayUrl,
              contentType: 'audio/mpeg',
              track,
              startSec: 0,
              volume: player.volume,
            },
            queueState,
            playOpts,
          );
          if (!applied) {
            minted.rollback();
            return false;
          }
          minted.commit();
          jukeboxSessionSeq.set(playerId, manager.getCommandSequence(playerId));
          return true;
        } catch (err) {
          minted.rollback();
          throw err;
        }
      }
      return manager.playStream(
        playerId,
        {
          streamUrl: safeRadio.href,
          contentType: 'audio/mpeg',
          track,
          startSec: 0,
          volume: player.volume,
        },
        queueState,
        playOpts,
      );
    }

    if (!track.fileId || !UUID_RE.test(track.fileId)) {
      throw new Error('Hardware speakers require an owned local track with a valid fileId or a live radio streamUrl');
    }
    const { rows: [fileRow] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [track.fileId],
    );
    if (!fileRow) throw new Error('Audio file not found in library');
    const minted = mintProvisionalStreamToken({
      fileId: fileRow.id,
      playerId,
      filePath: fileRow.path,
      protocol: player.primaryProtocol,
      noConvert: !policyOf(req.user).transcode,
    });
    const baseUrl = player.primaryProtocol === 'jukebox'
      ? `http://127.0.0.1:${(req.socket?.localPort || process.env.PORT || '4000')}`
      : resolveLanBaseUrl(req);
    const streamUrl = `${baseUrl}/api/music/players/stream/${minted.token}.${minted.ext}`;
    try {
      const applied = await manager.playStream(
        playerId,
        {
          streamUrl,
          contentType: minted.contentType,
          track,
          startSec,
          volume: player.volume,
        },
        queueState,
        playOpts,
      );
      if (!applied) {
        minted.rollback();
        return false;
      }
      minted.commit();
      if (player.primaryProtocol === 'jukebox') {
        jukeboxSessionSeq.set(playerId, manager.getCommandSequence(playerId));
      }
      return true;
    } catch (err) {
      minted.rollback();
      throw err;
    }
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

  const STATIC_PROTOCOLS = ['sonos', 'cast', 'dlna', 'airplay', 'sendspin', 'snapcast', 'squeezelite', 'wiim', 'heos', 'bluos', 'musiccast', 'mpd'] as const;
  const STATIC_DEFAULT_PORTS: Record<(typeof STATIC_PROTOCOLS)[number], number> = {
    sonos: 1400,
    cast: 8009,
    dlna: 1400,
    airplay: 7000,
    sendspin: 8927,
    snapcast: 1705,
    squeezelite: 9000,
    wiim: 80,
    heos: 1255,
    bluos: 11000,
    musiccast: 80,
    mpd: 6600,
  };

  app.post<{
    Body: { protocol: (typeof STATIC_PROTOCOLS)[number]; name: string; host: string; port?: number };
  }>('/api/music/players/static', {
    schema: {
      body: {
        type: 'object',
        required: ['protocol', 'name', 'host'],
        additionalProperties: false,
        properties: {
          protocol: { enum: [...STATIC_PROTOCOLS] },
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
    const defaultPort = STATIC_DEFAULT_PORTS[req.body.protocol];
    const port = req.body.port ?? defaultPort;
    const hostUrl = host.includes(':') && !host.startsWith('[') ? `http://[${host}]:${port}/` : `http://${host}:${port}/`;
    try {
      await assertSafeSpeakerUrl(hostUrl, { allowLoopback: allowLoopbackSpeakers });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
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
    // Look up including disabled players so an admin can re-enable a previously disabled speaker.
    const player = manager.getPlayer(req.params.id, { includeDisabled: true });
    const { rows: [existingRow] } = await db.query<{
      protocol: PlayerProtocol;
      name: string;
      preferred_protocol: PlayerProtocol | null;
      enabled: boolean;
    }>(
      `select protocol, name, preferred_protocol, enabled from music_player_config where kind = 'override' and player_id = $1`,
      [req.params.id],
    );
    if (!player && !existingRow) return reply.code(404).send({ error: 'Player not found' });

    const existingOverride = manager.getOverride(req.params.id);
    const hasName = Object.prototype.hasOwnProperty.call(req.body, 'customName');
    const hasPreferred = Object.prototype.hasOwnProperty.call(req.body, 'preferredProtocol');
    const hasEnabled = Object.prototype.hasOwnProperty.call(req.body, 'enabled');

    const name = hasName
      ? (req.body.customName?.trim() || existingRow?.name || player?.name || req.params.id)
      : (existingOverride?.customName ?? existingRow?.name ?? player?.name ?? req.params.id);
    const preferred: PlayerProtocol | null = hasPreferred
      ? (req.body.preferredProtocol ?? null)
      : (existingOverride?.preferredProtocol ?? existingRow?.preferred_protocol ?? null);
    const enabled = hasEnabled
      ? Boolean(req.body.enabled)
      : (existingOverride?.enabled ?? existingRow?.enabled ?? true);
    const protocol: PlayerProtocol = player?.primaryProtocol ?? existingRow?.protocol ?? 'dlna';

    await db.query(
      `insert into music_player_config (kind, player_id, protocol, name, preferred_protocol, enabled, updated_at)
       values ('override', $1, $2, $3, $4, $5, now())
       on conflict (player_id) where kind = 'override' and player_id is not null do update set
         name = excluded.name,
         preferred_protocol = excluded.preferred_protocol,
         enabled = excluded.enabled,
         updated_at = now()`,
      [req.params.id, protocol, name, preferred, enabled],
    );
    manager.setOverride(req.params.id, { customName: name, preferredProtocol: preferred, enabled });
    return { ok: true, players: visiblePlayersFor(req) };
  });

  app.post<{
    Params: { id: string };
    Body: {
      action: 'play' | 'pause' | 'resume' | 'stop' | 'next' | 'prev' | 'seek' | 'volume' | 'mute' | 'group-volume' | 'group-mute' | 'transfer' | 'group' | 'ungroup';
      queue?: QueueTrack[];
      queueIndex?: number;
      positionSec?: number;
      volume?: number;
      volumeMode?: GroupVolumeMode;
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
          action: { enum: ['play', 'pause', 'resume', 'stop', 'next', 'prev', 'seek', 'volume', 'mute', 'group-volume', 'group-mute', 'transfer', 'group', 'ungroup'] },
          queue: { type: 'array', maxItems: 250 },
          queueIndex: { type: 'integer', minimum: 0 },
          positionSec: { type: 'number', minimum: 0 },
          volume: { type: 'number', minimum: 0, maximum: 1 },
          volumeMode: { enum: ['proportional', 'absolute'] },
          muted: { type: 'boolean' },
          coordinatorId: { type: 'string', minLength: 2, maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    // Playback rules (playback-policy.ts): starting or moving playback needs them; stopping, pausing and volume never do.
    const why = !['pause', 'stop', 'volume', 'mute', 'group-volume', 'group-mute'].includes(req.body.action) && playbackRefusal(req, req.user);
    if (why) return reply.code(403).send({ error: why, code: 'playback-policy' });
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
        revokePlayerTokens(player.id);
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
      } else if (action === 'group-volume') {
        if (typeof req.body.volume !== 'number') return reply.code(400).send({ error: 'volume (0..1) is required' });
        const gv = await manager.setGroupVolume(player.id, req.body.volume, { mode: req.body.volumeMode });
        if (gv.members.length === 0 && gv.failed.length > 0) {
          return reply.code(502).send({ error: gv.failed.map((f) => `${f.name ?? f.playerId}: ${f.error}`).join('; '), failed: gv.failed });
        }
        return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id), players: visiblePlayersFor(req), groupVolume: gv };
      } else if (action === 'group-mute') {
        const gm = await manager.setGroupMute(player.id, Boolean(req.body.muted));
        if (gm.memberIds.length === 0 && gm.failed.length > 0) {
          return reply.code(502).send({ error: gm.failed.map((f) => `${f.name ?? f.playerId}: ${f.error}`).join('; '), failed: gm.failed });
        }
        return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id), players: visiblePlayersFor(req), groupMute: gm };
      } else if (action === 'group') {
        if (!req.body.coordinatorId) return reply.code(400).send({ error: 'coordinatorId is required to group speakers' });
        await manager.joinGroup(player.id, req.body.coordinatorId);
        return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id), players: visiblePlayersFor(req) };
      } else if (action === 'ungroup') {
        await manager.leaveGroup(player.id);
        return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id), players: visiblePlayersFor(req) };
      }
      return { ok: true, routed: player.primaryProtocol, player: manager.getPlayer(player.id) };
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  const GROUPABLE_PROTOCOLS = ['sonos', 'sendspin', 'snapcast', 'squeezelite', 'wiim', 'heos', 'bluos', 'homeassistant'] as const;

  app.post<{
    Body: {
      action: 'set' | 'whole-house' | 'ungroup-all';
      coordinatorId?: string;
      memberIds?: string[];
      protocol?: (typeof GROUPABLE_PROTOCOLS)[number];
    };
  }>('/api/music/players/group', {
    schema: {
      body: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { enum: ['set', 'whole-house', 'ungroup-all'] },
          coordinatorId: { type: 'string', minLength: 2, maxLength: 120 },
          memberIds: { type: 'array', maxItems: 64, items: { type: 'string', minLength: 2, maxLength: 120 } },
          protocol: { enum: [...GROUPABLE_PROTOCOLS] },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    try {
      const { action } = req.body;
      if (action === 'set') {
        if (!req.body.coordinatorId) return reply.code(400).send({ error: 'coordinatorId is required for action "set"' });
        if (!Array.isArray(req.body.memberIds)) return reply.code(400).send({ error: 'memberIds array is required for action "set"' });
        if (!manager.getPlayer(req.body.coordinatorId)) return reply.code(404).send({ error: 'Coordinator player not found' });
        const result = await manager.setGroupMembers(req.body.coordinatorId, req.body.memberIds, req.body.protocol);
        if (result.joined.length === 0 && result.left.length === 0 && result.failed.length > 0) {
          return reply.code(502).send({
            error: result.failed.map((f) => `${f.name ?? f.playerId}: ${f.error}`).join('; '),
            result,
            players: visiblePlayersFor(req),
          });
        }
        return { ok: true, result, players: visiblePlayersFor(req) };
      }
      if (action === 'whole-house') {
        if (req.body.coordinatorId && !manager.getPlayer(req.body.coordinatorId)) {
          return reply.code(404).send({ error: 'Coordinator player not found' });
        }
        const result = await manager.groupAll({
          coordinatorId: req.body.coordinatorId,
          protocol: req.body.protocol,
        });
        if (result.joined.length === 0 && result.left.length === 0 && result.failed.length > 0) {
          return reply.code(502).send({
            error: result.failed.map((f) => `${f.name ?? f.playerId}: ${f.error}`).join('; '),
            result,
            players: visiblePlayersFor(req),
          });
        }
        return { ok: true, result, players: visiblePlayersFor(req) };
      }
      // ungroup-all
      const result = await manager.ungroupAll({
        coordinatorId: req.body.coordinatorId,
        protocol: req.body.protocol,
      });
      if (result.ungrouped.length === 0 && result.failed.length > 0) {
        return reply.code(502).send({
          error: result.failed.map((f) => `${f.name ?? f.playerId}: ${f.error}`).join('; '),
          result,
          players: visiblePlayersFor(req),
        });
      }
      return { ok: true, result, players: visiblePlayersFor(req) };
    } catch (err) {
      const msg = (err as Error).message;
      const isClientErr = /not found|at least 2|does not support/i.test(msg);
      return reply.code(isClientErr ? 400 : 502).send({ error: msg });
    }
  });

  // ---------- 2b. Home Assistant `media_player` Bridge Configuration (Admin) ----------
  app.get('/api/music/players/homeassistant', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can view Home Assistant bridge settings' });
    }
    const cfg = await getSetting<HomeAssistantConfig>(db, 'music.homeassistant');
    return {
      enabled: Boolean(cfg?.enabled),
      url: cfg?.url ?? '',
      ttsEntityId: cfg?.ttsEntityId ?? '',
      hasToken: Boolean(cfg?.token),
    };
  });

  app.put<{
    Body: { enabled: boolean; url: string; token?: string; ttsEntityId?: string | null };
  }>('/api/music/players/homeassistant', {
    schema: {
      body: {
        type: 'object',
        required: ['enabled', 'url'],
        additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          url: { type: 'string', maxLength: 500 },
          token: { type: 'string', maxLength: 1024 },
          ttsEntityId: { type: ['string', 'null'], maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can configure Home Assistant bridge' });
    }
    const prev = await getSetting<HomeAssistantConfig>(db, 'music.homeassistant');
    const rawUrl = req.body.url.trim().replace(/\/+$/, '');
    const token = req.body.token?.trim() || prev?.token || '';
    if (req.body.enabled) {
      if (!rawUrl) return reply.code(400).send({ error: 'Home Assistant URL is required when enabled' });
      if (!token) return reply.code(400).send({ error: 'Home Assistant Long-Lived Access Token is required' });
      try {
        await assertSafeSpeakerUrl(rawUrl, { allowLoopback: allowLoopbackSpeakers });
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    } else if (rawUrl) {
      try {
        await assertSafeSpeakerUrl(rawUrl, { allowLoopback: allowLoopbackSpeakers });
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }
    const nextCfg: HomeAssistantConfig = {
      enabled: req.body.enabled,
      url: rawUrl,
      token,
      ttsEntityId: req.body.ttsEntityId?.trim() || null,
    };
    await setSetting(db, 'music.homeassistant', sealFields(nextCfg));
    if (nextCfg.enabled) {
      await manager.discoverAll(2500).catch(() => undefined);
    } else {
      manager.removeDiscoveredByProtocol('homeassistant');
    }
    return {
      ok: true,
      enabled: nextCfg.enabled,
      url: nextCfg.url,
      ttsEntityId: nextCfg.ttsEntityId ?? '',
      hasToken: Boolean(nextCfg.token),
      players: visiblePlayersFor(req),
    };
  });

  app.post<{
    Body?: { url?: string; token?: string; ttsEntityId?: string | null };
  }>('/api/music/players/homeassistant/test', {
    schema: {
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          url: { type: 'string', maxLength: 500 },
          token: { type: 'string', maxLength: 1024 },
          ttsEntityId: { type: ['string', 'null'], maxLength: 120 },
        },
      },
    },
  }, async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can test Home Assistant connectivity' });
    }
    const prev = await getSetting<HomeAssistantConfig>(db, 'music.homeassistant');
    const url = (req.body?.url?.trim() || prev?.url || '').replace(/\/+$/, '');
    const token = req.body?.token?.trim() || prev?.token || '';
    if (!url || !token) {
      return reply.code(400).send({ error: 'Provide both Home Assistant URL and Long-Lived Access Token' });
    }
    try {
      await assertSafeSpeakerUrl(url, { allowLoopback: allowLoopbackSpeakers });
      return await haProvider.testConnection({
        enabled: true,
        url,
        token,
        ttsEntityId: req.body?.ttsEntityId ?? prev?.ttsEntityId ?? null,
      });
    } catch (err) {
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  // ---------- 2c. TTS / Audio Announcement Ducking & Auto-Resume ----------
  app.post<{
    Params: { id: string };
    Body: {
      audioUrl?: string;
      text?: string;
      title?: string;
      volume?: number;
      durationSec?: number;
      chime?: boolean;
      waitForRestore?: boolean;
    };
  }>('/api/music/players/:id/announce', {
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', minLength: 2, maxLength: 120 } } },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          audioUrl: { type: 'string', maxLength: 1024 },
          text: { type: 'string', maxLength: 400 },
          title: { type: 'string', maxLength: 120 },
          volume: { type: 'number', minimum: 0, maximum: 1 },
          durationSec: { type: 'number', minimum: 0.5, maximum: 60 },
          chime: { type: 'boolean' },
          waitForRestore: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    const player = manager.getPlayer(req.params.id);
    if (!player) return reply.code(404).send({ error: 'Player not found' });

    const rawAudioUrl = req.body.audioUrl?.trim();
    const text = req.body.text?.trim();
    const chime = Boolean(req.body.chime);
    if (!rawAudioUrl && !text && !chime) {
      return reply.code(400).send({ error: 'Provide audioUrl, text, or chime: true for an announcement' });
    }

    let validatedAudioUrl: string | undefined;
    if (rawAudioUrl) {
      try {
        const isAdmin = !req.user || can(req.user, 'admin');
        validatedAudioUrl = (await assertSafeSpeakerUrl(rawAudioUrl, {
          allowLoopback: allowLoopbackSpeakers,
          publicOnly: !isAdmin,
        })).href;
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
    }

    // 1. Muse Connect browser target -> push announce event over SSE (ducks browser audio, plays clip/speechSynthesis, restores!)
    if (player.primaryProtocol === 'connect') {
      const clientId = player.id.replace(/^connect:/, '');
      if (!(await canControlConnectPlayer(req, clientId))) {
        return reply.code(403).send({ error: 'Not allowed to announce on another user’s private device' });
      }
      const ownerKey = connectOwners.get(clientId) ?? 'local';
      publish('music-connect', {
        kind: 'announce',
        targetClientId: clientId,
        ownerKey,
        audioUrl: validatedAudioUrl,
        text,
        title: req.body.title?.trim() || 'Announcement',
        volume: req.body.volume,
        chime,
        fromUser: req.user?.username ?? 'Muse',
      });
      return { ok: true, routed: 'connect', ducked: player.state === 'playing' };
    }

    // 2. Hardware speaker target (duck -> announce -> restore volume & auto-resume previous track)
    let tempToken: string | null = null;
    let tempFilePath: string | null = null;
    let streamUrl = validatedAudioUrl;
    let contentType = 'audio/mpeg';
    let durationSec = req.body.durationSec;

    const cleanupTemp = () => {
      if (tempToken) {
        const tok = tempToken;
        tempToken = null;
        deleteStreamToken(tok);
      }
      if (tempFilePath) {
        const p = tempFilePath;
        tempFilePath = null;
        void unlink(p).catch(() => undefined);
      }
    };

    try {
      // For local server Jukebox (`ffplay`), relay remote announcement URLs via Muse's SSRF-safe loopback stream endpoint.
      if (streamUrl && player.primaryProtocol === 'jukebox') {
        tempToken = randomBytes(32).toString('hex');
        streamTokens.set(tempToken, {
          token: tempToken,
          remoteRelayUrl: streamUrl,
          playerId: player.id,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        const baseUrl = `http://127.0.0.1:${(req.socket?.localPort || process.env.PORT || '4000')}`;
        streamUrl = `${baseUrl}/api/music/players/stream/${tempToken}.audio`;
      }

      // Synthesize a local TTS or chime clip if no audioUrl was provided (unless Home Assistant handles text natively).
      if (!streamUrl && !(player.primaryProtocol === 'homeassistant' && text)) {
        const clip = await synthesizeAnnouncementClip({ text, chime });
        tempFilePath = clip.filePath;
        contentType = clip.contentType;
        durationSec = durationSec ?? clip.durationSec;
        tempToken = randomBytes(32).toString('hex');
        streamTokens.set(tempToken, {
          token: tempToken,
          tempFilePath: clip.filePath,
          contentType: clip.contentType,
          playerId: player.id,
          expiresAt: Date.now() + 5 * 60 * 1000,
        });
        const baseUrl = player.primaryProtocol === 'jukebox'
          ? `http://127.0.0.1:${(req.socket?.localPort || process.env.PORT || '4000')}`
          : resolveLanBaseUrl(req);
        streamUrl = `${baseUrl}/api/music/players/stream/${tempToken}.${clip.ext}`;
      }

      const restoreFromSnapshot = async (
        snapshot: AnnouncePlaybackSnapshot,
        expectedSeq: number,
        pauseAfterStart: boolean,
      ) => {
        if (!snapshot.track) return;
        await startHardwareTrack(
          req,
          player.id,
          snapshot.track,
          snapshot.positionSec,
          { queue: snapshot.queue, queueIndex: snapshot.queueIndex },
          { expectedSeq, pauseAfterStart },
        );
      };

      const result = await manager.announce(player.id, {
        streamUrl,
        contentType,
        text,
        title: req.body.title?.trim() || 'Announcement',
        volume: req.body.volume,
        durationSec,
        waitForRestore: req.body.waitForRestore,
        onDone: cleanupTemp,
        resumePlayback: (snapshot, expectedSeq) => restoreFromSnapshot(snapshot, expectedSeq, false),
        restorePaused: (snapshot, expectedSeq) => restoreFromSnapshot(snapshot, expectedSeq, true),
      });
      return { ok: true, routed: player.primaryProtocol, ...result };
    } catch (err) {
      cleanupTemp();
      return reply.code(502).send({ error: (err as Error).message });
    }
  });

  // ---------- 3. Scoped Capability Hardware Stream Endpoint (cookie-free for Sonos / Cast / DLNA) ----------
  app.get<{ Params: { token: string }; Querystring: { sub?: string } }>('/api/music/players/stream/:token', async (req, reply) => {
    pruneExpiredTokens();
    const raw = req.params.token.split('.')[0] ?? '';
    const entry = streamTokens.get(raw);
    if (!entry || entry.expiresAt <= Date.now()) {
      reply.header('cache-control', 'no-store');
      return reply.code(404).send({ error: 'Stream token expired or invalid' });
    }
    if (entry.remoteRelayUrl) {
      const requestedSub = typeof req.query.sub === 'string' && req.query.sub.trim() ? req.query.sub.trim() : null;
      if (requestedSub && !entry.allowedSubUrls?.has(requestedSub)) {
        reply.header('cache-control', 'no-store');
        return reply.code(403).send({ error: 'Requested sub-stream URL is not part of this relay playlist' });
      }
      const targetUrl = requestedSub ?? entry.remoteRelayUrl;
      return relayRemoteAudioStream(req, reply, targetUrl, {
        allowLoopback: allowLoopbackSpeakers,
        relayPrefix: `/api/music/players/stream/${entry.token}.m3u8?sub=`,
        streamMode: 'jukebox-relay',
        onRewrittenUrl: (absUrl) => {
          entry.allowedSubUrls ??= new Set();
          if (entry.allowedSubUrls.size < 2048) entry.allowedSubUrls.add(absUrl);
        },
      });
    }
    if (entry.tempFilePath) {
      return sendAudioFileWithRange(req, reply, entry.tempFilePath, entry.contentType ?? 'audio/wav', {
        cacheControl: 'no-store',
        extraHeaders: { 'x-muse-stream-mode': 'announce' },
      });
    }
    if (!entry.fileId) {
      reply.header('cache-control', 'no-store');
      return reply.code(404).send({ error: 'Stream token has no associated audio source' });
    }
    const { rows: [fRow] } = await db.query<{ id: string; path: string }>(
      `select f.id, f.path from file f join work w on w.id = f.work_id
        where f.id = $1 and w.kind in ('artist', 'album', 'track') and w.added_at is not null and w.status = 'active'`,
      [entry.fileId],
    );
    if (!fRow) {
      reply.header('cache-control', 'no-store');
      return reply.code(404).send({ error: 'Audio file not found' });
    }
    return streamAudioWithProfile(req, reply, fRow, {
      format: entry.format,
      bitrate: entry.bitrate,
      cacheControl: 'no-store',
    });
  });

  // ---------- 4. Muse Jam — LAN QR Collaborative Live Queues ----------
  app.get('/api/music/jam', async (req) => {
    const uid = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const { rows } = isAdmin
      ? await db.query<JamRow>(`select * from music_jam_session where expires_at > now() order by updated_at desc limit 20`)
      : await db.query<JamRow>(
        `select * from music_jam_session
          where expires_at > now()
            and (host_user_id = $1 or participants @> jsonb_build_array(jsonb_build_object('id', $1::text)))
          order by updated_at desc limit 20`,
        [uid],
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
          queue: { type: 'array', maxItems: MAX_JAM_QUEUE },
          queueIndex: { type: 'integer', minimum: 0 },
          playing: { type: 'boolean' },
          positionSec: { type: 'number', minimum: 0 },
          allowGuestControl: { type: 'boolean' },
        },
      },
    },
  }, async (req, reply) => {
    await ensureConfigLoaded();
    const hostId = req.user?.id ?? 'local';
    const hostName = req.user?.username ?? 'Muse Host';
    const targetPlayerId = req.body.targetPlayerId ?? null;

    // Validate that targetPlayerId exists and that the creator is authorized to share a private Connect device.
    if (targetPlayerId) {
      const target = manager.getPlayer(targetPlayerId);
      if (!target) {
        return reply.code(404).send({ error: 'Target player not found' });
      }
      if (target.primaryProtocol === 'connect') {
        const clientId = target.id.replace(/^connect:/, '');
        const owner = connectOwners.get(clientId);
        if (owner && owner !== 'local' && owner !== hostId && req.user && !can(req.user, 'admin')) {
          return reply.code(403).send({ error: 'You cannot share another user’s private device in a Jam' });
        }
      }
    }

    const title = req.body.title?.trim() || `${hostName}’s Jam`;
    const participants = [{ id: hostId, name: hostName, joinedAt: new Date().toISOString() }];
    const queue = Array.isArray(req.body.queue) ? req.body.queue : [];
    const queueIndex = Math.max(0, Math.min(Math.max(0, queue.length - 1), req.body.queueIndex ?? 0));

    // Reclaim expired Jam codes before inserting, and retry on unique code collision.
    await db.query(`delete from music_jam_session where expires_at <= now()`);

    let row: JamRow | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = generateJamCode();
      try {
        const res = await db.query<JamRow>(
          `insert into music_jam_session (
             code, host_user_id, host_name, target_player_id, title,
             queue, queue_index, playing, position_sec, allow_guest_control, participants
           ) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb)
           returning *`,
          [
            code, hostId, hostName, targetPlayerId, title,
            JSON.stringify(queue), queueIndex, Boolean(req.body.playing), req.body.positionSec ?? 0,
            req.body.allowGuestControl ?? true, JSON.stringify(participants),
          ],
        );
        row = res.rows[0];
        break;
      } catch (err) {
        if ((err as { code?: string }).code === '23505') continue;
        throw err;
      }
    }
    if (!row) {
      return reply.code(503).send({ error: 'Could not allocate a unique Jam code — please try again' });
    }
    const seq = nextJamSeq();
    const jam = serializeJam(row);
    publish('music-jam', { kind: 'created', code: jam.code, seq, jam });
    return reply.code(201).send({ ...jam, seq });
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
    return serializeJam(row);
  });

  app.post<{ Params: { code: string } }>('/api/music/jam/:code/join', {
    schema: { params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } } },
  }, async (req, reply) => {
    const code = req.params.code.trim().toUpperCase();
    const uid = req.user?.id ?? 'local';
    const uname = req.user?.username ?? 'Guest';

    // Serialize concurrent joins with FOR UPDATE so simultaneous guests never overwrite each other.
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [row] } = await client.query<JamRow>(
        `select * from music_jam_session where code = $1 and expires_at > now() for update`,
        [code],
      );
      if (!row) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Jam session not found or expired' });
      }
      const participants = Array.isArray(row.participants) ? [...row.participants] : [];
      if (!participants.some((p) => p.id === uid)) {
        participants.push({ id: uid, name: uname, joinedAt: new Date().toISOString() });
        const { rows: [updated] } = await client.query<JamRow>(
          `update music_jam_session set participants = $2::jsonb, updated_at = now() where id = $1 returning *`,
          [row.id, JSON.stringify(participants)],
        );
        if (!updated) {
          await client.query('rollback');
          return reply.code(404).send({ error: 'Jam session ended' });
        }
        await client.query('commit');
        const seq = nextJamSeq();
        const jam = serializeJam(updated);
        publish('music-jam', { kind: 'updated', code: jam.code, seq, jam });
        return { ...jam, seq };
      }
      await client.query('commit');
      return serializeJam(row);
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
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
    const uid = req.user?.id ?? 'local';

    // Moving to another track, or taking the playing one away, starts the next on the host's player: the same rules as `control`.
    const why = ['jump', 'remove'].includes(req.body.op) && playbackRefusal(req, req.user);
    if (why) return reply.code(403).send({ error: why, code: 'playback-policy' });

    // Validate track payload upfront before locking row.
    let validatedTrack: QueueTrack | undefined;
    if (req.body.op === 'add' || req.body.op === 'playNext') {
      const check = validateTrackInput(req.body.track);
      if (!check.ok) return reply.code(400).send({ error: check.error });
      validatedTrack = check.track;
    }

    // Lock the Jam row FOR UPDATE to serialize competing queue edits.
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [row] } = await client.query<JamRow>(
        `select * from music_jam_session where code = $1 and expires_at > now() for update`,
        [code],
      );
      if (!row) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Jam session not found or expired' });
      }

      const isHostOrAdmin = uid === row.host_user_id || !req.user || can(req.user, 'admin');
      if ((req.body.op === 'remove' || req.body.op === 'jump') && !isHostOrAdmin && !row.allow_guest_control) {
        await client.query('rollback');
        return reply.code(403).send({ error: 'Only the Jam host can remove or jump tracks' });
      }

      const queue = Array.isArray(row.queue) ? [...row.queue] : [];
      let queueIndex = row.queue_index;
      let playing = row.playing;
      let positionSec = row.position_sec;

      const prevActive = queue[queueIndex];
      const prevActiveKey = prevActive?.key ?? null;
      const prevActiveFileId = prevActive?.fileId ?? null;

      if (req.body.op === 'add' || req.body.op === 'playNext') {
        if (queue.length >= MAX_JAM_QUEUE) {
          await client.query('rollback');
          return reply.code(400).send({ error: `Jam queue is full (maximum ${MAX_JAM_QUEUE} tracks)` });
        }
        if (req.body.op === 'playNext' && queue.length > 0) {
          queue.splice(Math.min(queue.length, queueIndex + 1), 0, validatedTrack!);
        } else {
          queue.push(validatedTrack!);
        }
      } else if (req.body.op === 'remove') {
        const idx = req.body.index;
        if (idx == null || idx < 0 || idx >= queue.length) {
          await client.query('rollback');
          return reply.code(400).send({ error: 'Invalid queue index' });
        }
        queue.splice(idx, 1);
        if (idx < queueIndex) queueIndex = Math.max(0, queueIndex - 1);
        else if (queueIndex >= queue.length) queueIndex = Math.max(0, queue.length - 1);
      } else if (req.body.op === 'jump') {
        const idx = req.body.index;
        if (idx == null || idx < 0 || idx >= queue.length) {
          await client.query('rollback');
          return reply.code(400).send({ error: 'Invalid queue index' });
        }
        queueIndex = idx;
      }

      // Keep playback state coherent when the active track changes or the queue becomes empty.
      if (queue.length === 0) {
        queueIndex = 0;
        playing = false;
        positionSec = 0;
      } else {
        const nextActive = queue[queueIndex];
        const sameActive = nextActive && nextActive.key === prevActiveKey && (nextActive.fileId ?? null) === prevActiveFileId;
        if (!sameActive) {
          positionSec = 0;
        }
      }

      const { rows: [updated] } = await client.query<JamRow>(
        `update music_jam_session
            set queue = $2::jsonb, queue_index = $3, playing = $4, position_sec = $5, updated_at = now()
          where id = $1 returning *`,
        [row.id, JSON.stringify(queue), queueIndex, playing, positionSec],
      );
      if (!updated) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Jam session ended' });
      }
      await client.query('commit');
      const seq = nextJamSeq();
      const jam = serializeJam(updated);
      publish('music-jam', { kind: 'queue', code: jam.code, op: req.body.op, seq, by: req.user?.username ?? 'Guest', jam });
      return { ...jam, seq };
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  app.post<{
    Params: { code: string };
    Body: {
      action: 'play' | 'pause' | 'next' | 'prev' | 'seek' | 'sync';
      positionSec?: number;
      queueIndex?: number;
      playing?: boolean;
      opId?: string;
    };
  }>('/api/music/jam/:code/control', {
    schema: {
      params: { type: 'object', properties: { code: { type: 'string', minLength: 4, maxLength: 12 } } },
      body: {
        type: 'object',
        required: ['action'],
        additionalProperties: false,
        properties: {
          action: { enum: ['play', 'pause', 'next', 'prev', 'seek', 'sync'] },
          positionSec: { type: 'number', minimum: 0 },
          queueIndex: { type: 'integer', minimum: 0 },
          playing: { type: 'boolean' },
          opId: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (req, reply) => {
    // The same playback rules as a speaker's own commands: a Jam moves the speaker it is bound to, as whoever pressed the button.
    const why = !['pause', 'sync'].includes(req.body.action) && playbackRefusal(req, req.user);
    if (why) return reply.code(403).send({ error: why, code: 'playback-policy' });
    const code = req.params.code.trim().toUpperCase();
    const uid = req.user?.id ?? 'local';
    const opId = req.body.opId || randomBytes(8).toString('hex');

    let updated: JamRow | undefined;
    let prevQueueIndex = 0;
    let transitioned = false;
    let explicitIndexChange = false;

    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [row] } = await client.query<JamRow>(
        `select * from music_jam_session where code = $1 and expires_at > now() for update`,
        [code],
      );
      if (!row) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Jam session not found or expired' });
      }

      const targetConnectOwner = row.target_player_id?.startsWith('connect:')
        ? connectOwners.get(row.target_player_id.slice('connect:'.length))
        : undefined;
      const isTargetOwner = Boolean(targetConnectOwner && (targetConnectOwner === 'local' || targetConnectOwner === uid));
      const isHostOrAdmin = uid === row.host_user_id || !req.user || can(req.user, 'admin');

      if (req.body.action === 'sync') {
        if (!isHostOrAdmin && !isTargetOwner) {
          await client.query('rollback');
          return reply.code(403).send({ error: 'Only the Jam target device or host can sync playback progress' });
        }
      } else if (!isHostOrAdmin && !row.allow_guest_control) {
        await client.query('rollback');
        return reply.code(403).send({ error: 'Guest playback control is disabled for this Jam' });
      }

      const queue = Array.isArray(row.queue) ? row.queue : [];
      prevQueueIndex = row.queue_index;
      let playing = row.playing;
      let queueIndex = row.queue_index;
      let positionSec = row.position_sec;

      if (req.body.action === 'sync') {
        if (typeof req.body.queueIndex === 'number' && req.body.queueIndex >= 0 && req.body.queueIndex < queue.length) {
          queueIndex = req.body.queueIndex;
        }
        if (typeof req.body.positionSec === 'number') positionSec = req.body.positionSec;
        if (typeof req.body.playing === 'boolean') playing = req.body.playing;
      } else if (req.body.action === 'play') {
        playing = true;
        if (typeof req.body.queueIndex === 'number' && req.body.queueIndex < queue.length) {
          explicitIndexChange = req.body.queueIndex !== prevQueueIndex;
          queueIndex = req.body.queueIndex;
          positionSec = 0;
        }
      } else if (req.body.action === 'pause') {
        playing = false;
        if (typeof req.body.positionSec === 'number') positionSec = req.body.positionSec;
      } else if (req.body.action === 'next') {
        if (queueIndex + 1 < queue.length) {
          queueIndex += 1;
          positionSec = 0;
          playing = true;
          transitioned = true;
        }
      } else if (req.body.action === 'prev') {
        if (queueIndex > 0) {
          queueIndex -= 1;
          positionSec = 0;
          playing = true;
          transitioned = true;
        }
      } else if (req.body.action === 'seek' && typeof req.body.positionSec === 'number') {
        positionSec = req.body.positionSec;
      }

      const res = await client.query<JamRow>(
        `update music_jam_session
            set playing = $2, queue_index = $3, position_sec = $4, updated_at = now()
          where id = $1 returning *`,
        [row.id, playing, queueIndex, positionSec],
      );
      updated = res.rows[0];
      if (!updated) {
        await client.query('rollback');
        return reply.code(404).send({ error: 'Jam session ended' });
      }
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    // Assign ordering sequence at commit time so late hardware I/O cannot overwrite newer snapshots in clients.
    const seq = nextJamSeq();
    const jam = serializeJam(updated);
    let targetDelivery: TargetDeliveryStatus | undefined;

    // Forward Jam playback control directly to bound hardware speakers (Sonos/Cast/DLNA/Jukebox).
    if (req.body.action !== 'sync' && jam.targetPlayerId && !jam.targetPlayerId.startsWith('connect:')) {
      await ensureConfigLoaded();
      const target = manager.getPlayer(jam.targetPlayerId);
      if (!target) {
        targetDelivery = { attempted: true, ok: false, error: 'Bound speaker is offline or unavailable' };
      } else {
        try {
          if (req.body.action === 'pause') {
            await manager.pause(target.id);
            targetDelivery = { attempted: true, ok: true };
          } else if (req.body.action === 'seek') {
            await manager.seek(target.id, jam.positionSec);
            targetDelivery = { attempted: true, ok: true };
          } else if (req.body.action === 'next' || req.body.action === 'prev') {
            if (!transitioned) {
              // Keep a paused speaker paused when navigation cannot advance/retreat.
              targetDelivery = { attempted: false, ok: true };
            } else {
              const tr = jam.queue[jam.queueIndex];
              if (!tr?.fileId) {
                targetDelivery = { attempted: true, ok: false, error: 'Selected track has no local audio file for hardware playback' };
              } else {
                await startHardwareTrack(req, target.id, tr, 0, { queue: jam.queue, queueIndex: jam.queueIndex });
                targetDelivery = { attempted: true, ok: true };
              }
            }
          } else if (req.body.action === 'play') {
            const tr = jam.queue[jam.queueIndex];
            const sameLoadedPausedTrack = !explicitIndexChange
              && target.state === 'paused'
              && Boolean(tr?.fileId)
              && target.currentTrack?.fileId === tr?.fileId;
            if (sameLoadedPausedTrack) {
              // Resume paused hardware speaker in-place without reloading from 0s!
              await manager.resume(target.id);
              targetDelivery = { attempted: true, ok: true };
            } else if (!tr?.fileId) {
              targetDelivery = { attempted: true, ok: false, error: 'Selected track has no local audio file for hardware playback' };
            } else {
              await startHardwareTrack(req, target.id, tr, jam.positionSec, { queue: jam.queue, queueIndex: jam.queueIndex });
              targetDelivery = { attempted: true, ok: true };
            }
          }
        } catch (err) {
          targetDelivery = { attempted: true, ok: false, error: (err as Error).message };
        }
      }
    }

    publish('music-jam', {
      kind: req.body.action === 'sync' ? 'sync' : 'control',
      code: jam.code,
      action: req.body.action,
      explicitIndexChange,
      seq,
      opId,
      by: req.user?.username ?? 'Guest',
      jam,
      ...(targetDelivery ? { targetDelivery } : {}),
    });
    return {
      ...jam,
      seq,
      opId,
      ...(targetDelivery ? { targetDelivery } : {}),
    };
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
    const seq = nextJamSeq();
    publish('music-jam', { kind: 'ended', code, seq });
    return { ok: true };
  });

  return { manager, ensureConfigLoaded };
}
