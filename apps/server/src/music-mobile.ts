// Milestone M6 — Phase 2 Native Mobile Backend Launchpad:
// Server discovery, revocable Bearer + rotating Refresh device sessions, single-use QR pairing,
// cursor-based library Delta Sync (+ tombstones), Batch Offline Manifests, and CarPlay / Android Auto trees.
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { ServerCert } from './server-cert.ts';
import {
  AUTOMOTIVE_SEARCH_QUERY_SCHEMA,
  AUTOMOTIVE_TREE_QUERY_SCHEMA,
  BATCH_OFFLINE_MANIFEST_BODY_SCHEMA,
  buildMobilePairingUri,
  MOBILE_LOGIN_BODY_SCHEMA,
  MOBILE_PAIR_CREATE_BODY_SCHEMA,
  MOBILE_PAIR_REDEEM_BODY_SCHEMA,
  MOBILE_REFRESH_BODY_SCHEMA,
  MUSIC_PROTOCOL_VERSION,
  SYNC_QUERY_SCHEMA,
  type AutomotiveBrowseNode,
  type AutomotiveSearchResponse,
  type AutomotiveTreeResponse,
  type BatchOfflineManifestBundleDto,
  type BatchOfflineManifestRequest,
  type BatchOfflineManifestResponse,
  type MobileAudioFormat,
  type MobileAuthSessionResponse,
  type MobileDeviceSummary,
  type MobilePairingCreateResponse,
  type MobilePlatform,
  type MobileStreamProfile,
  type MobileUserInfo,
  type MusicDeltaSyncResponse,
  type OfflineTrackAssetDto,
  type ServerDiscoveryInfo,
  type SyncAlbumDto,
  type SyncArtistDto,
  type SyncEntityType,
  type SyncLikeDto,
  type SyncLyricOffsetDto,
  type SyncPlaylistDto,
  type SyncPlaylistTrackDto,
  type SyncRadioStationDto,
  type SyncTombstoneDto,
  type SyncTrackDto,
} from '@muse/music-protocol';
import { authClientIp, authEvents, can, checkPassword, endPairedStreams, hashToken, isBrowserSession, recordAuthEvent, revokeLeftovers, USER_COLS, type User } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';
import { COVER, streamableAudioSql } from './music.ts';
import { resolveLanBaseUrl } from './music-connect.ts';
import { clientIpForRateLimit, resolveEffectivePublicUrl, type StoredRemoteAccessMeta } from './music-remote.ts';
import { buildDailyMixes } from './opensubsonic.ts';

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL_MINUTES = 5;
const ACCESS_TOKEN_TTL_DAYS = 15;
const REFRESH_TOKEN_TTL_DAYS = 180;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_ATTEMPTS = 25;
const APP_VERSION = process.env.npm_package_version || '0.1.255';

const LOSSLESS_SQL = `(lower(f.path) like '%.flac' or lower(f.path) like '%.alac' or lower(f.path) like '%.wav' or lower(coalesce(f.facts->'mediaInfo'->>'musicFormat', '')) in ('flac', 'flac-24bit', 'alac', 'wav') or coalesce((f.facts->>'lossless')::boolean, false))`;
const BIT_DEPTH_SQL = `coalesce(case when (f.facts->'mediaInfo'->>'audioBitDepth') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'audioBitDepth')::int end, case when (f.facts->>'bitDepth') ~ '^\\d+$' then (f.facts->>'bitDepth')::int end)`;
const SAMPLE_RATE_SQL = `case when (f.facts->'mediaInfo'->>'audioSampleRateKhz') ~ '^\\d+(\\.\\d+)?$' then (f.facts->'mediaInfo'->>'audioSampleRateKhz')::float8 end`;
const BITRATE_SQL = `case when (f.facts->'mediaInfo'->>'bitrateKbps') ~ '^\\d+$' then (f.facts->'mediaInfo'->>'bitrateKbps')::int end`;
const HIRES_SQL = `(${LOSSLESS_SQL} and (coalesce(${BIT_DEPTH_SQL}, 0) >= 24 or coalesce(${SAMPLE_RATE_SQL}, 0) > 48))`;

const PROFILE_BITRATE_KBPS: Record<Exclude<MobileStreamProfile, 'original'>, number> = {
  high: 256,
  medium: 160,
  low: 96,
};

type SyncStage = 'tracks' | 'albums' | 'artists' | 'playlists' | 'likes' | 'radio' | 'offsets';
const SYNC_STAGES: readonly SyncStage[] = ['tracks', 'albums', 'artists', 'playlists', 'likes', 'radio', 'offsets'];

type SyncCursor =
  | {
      v: 1;
      mode: 'full';
      snapshotAt: string;
      tombstoneSeq: number;
      stage: SyncStage;
      afterId: string | null;
    }
  | {
      v: 1;
      mode: 'delta';
      since: string;
      until?: string | null;
      tombstoneSeq: number;
      stage?: SyncStage | 'tombstones';
      afterId?: string | null;
    };

function encodeCursor(c: SyncCursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: string | undefined): SyncCursor | null {
  if (!raw?.trim()) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8')) as Record<string, unknown>;
    if (obj.v !== 1) return null;
    if (obj.mode === 'full') {
      if (typeof obj.snapshotAt !== 'string' || typeof obj.tombstoneSeq !== 'number') return null;
      if (typeof obj.stage !== 'string' || !SYNC_STAGES.includes(obj.stage as SyncStage)) return null;
      const afterId = typeof obj.afterId === 'string' && obj.afterId ? obj.afterId : null;
      return { v: 1, mode: 'full', snapshotAt: obj.snapshotAt, tombstoneSeq: obj.tombstoneSeq, stage: obj.stage as SyncStage, afterId };
    }
    if (obj.mode === 'delta') {
      if (typeof obj.since !== 'string' || typeof obj.tombstoneSeq !== 'number') return null;
      const until = typeof obj.until === 'string' ? obj.until : null;
      const stage = typeof obj.stage === 'string' && (obj.stage === 'tombstones' || SYNC_STAGES.includes(obj.stage as SyncStage))
        ? (obj.stage as SyncStage | 'tombstones')
        : undefined;
      const afterId = typeof obj.afterId === 'string' && obj.afterId ? obj.afterId : null;
      return { v: 1, mode: 'delta', since: obj.since, until, tombstoneSeq: obj.tombstoneSeq, stage, afterId };
    }
    return null;
  } catch {
    return null;
  }
}

function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i++) {
    raw += PAIR_ALPHABET[bytes[i]! % PAIR_ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizePairingCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
  } catch {
    return null;
  }
}

function resolveCover(coverUrl: string | null | undefined, albumMbid: string | null | undefined): string | null {
  if (coverUrl && coverUrl.trim()) return coverUrl.trim();
  if (albumMbid && albumMbid.trim()) return COVER(albumMbid.trim());
  return null;
}

function toMobileUser(u: User | null | undefined): MobileUserInfo | null {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    email: u.email,
    roles: u.roles,
    avatar: u.avatar,
  };
}

function estimateBytes(sizeBytes: number, durationMs: number | null, profile: MobileStreamProfile): number {
  if (profile === 'original') return Math.max(0, sizeBytes);
  const kbps = PROFILE_BITRATE_KBPS[profile];
  const sec = durationMs && durationMs > 0 ? durationMs / 1000 : 210;
  return Math.max(32_000, Math.round((kbps * 1000 / 8) * sec));
}

function buildStreamUrl(fileId: string, profile: MobileStreamProfile, format?: MobileAudioFormat): string {
  const qs = new URLSearchParams();
  if (profile !== 'original') qs.set('profile', profile);
  if (format && (profile !== 'original' || format === 'flac')) qs.set('format', format);
  const q = qs.toString();
  return q ? `/api/music/stream/${encodeURIComponent(fileId)}?${q}` : `/api/music/stream/${encodeURIComponent(fileId)}`;
}

function buildLyricsUrl(artist: string, title: string, fileId: string): string {
  const qs = new URLSearchParams({ artist, title, fileId });
  return `/api/music/lyrics?${qs.toString()}`;
}

export function musicMobileRoutes(app: FastifyInstance, { db, aggregatorUrl, cert }: { db: pg.Pool; aggregatorUrl?: string | null; cert?: () => Promise<ServerCert> }) {
  /** The server's own certificate as an app pins it (server-cert.ts). */
  const certificatePin = async () => { const info = (await cert?.().catch(() => undefined))?.info; return info && { sha256: info.sha256, spkiSha256: info.spkiSha256 }; };
  let cachedServerId: string | null = null;
  const rateBuckets = new Map<string, { count: number; resetAt: number }>();

  function checkRateLimit(key: string): boolean {
    const now = Date.now();
    // Prune stale buckets opportunistically to keep memory bounded
    if (rateBuckets.size > 500) {
      for (const [k, v] of rateBuckets.entries()) {
        if (v.resetAt <= now) rateBuckets.delete(k);
      }
    }
    const existing = rateBuckets.get(key);
    if (!existing || existing.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
      return true;
    }
    if (existing.count >= RATE_MAX_ATTEMPTS) return false;
    existing.count += 1;
    return true;
  }

  async function getOrCreateServerId(): Promise<string> {
    if (cachedServerId) return cachedServerId;
    const saved = await getSetting<string>(db, 'music.mobile.serverId');
    if (saved && saved.trim()) {
      cachedServerId = saved.trim();
      return cachedServerId;
    }
    const fresh = `muse-srv-${randomBytes(8).toString('hex')}`;
    await setSetting(db, 'music.mobile.serverId', fresh);
    cachedServerId = fresh;
    return fresh;
  }

  async function getServerName(): Promise<string> {
    const envName = process.env.MUSE_SERVER_NAME?.trim();
    if (envName) return envName.slice(0, 80);
    const saved = await getSetting<string>(db, 'music.mobile.serverName');
    if (saved?.trim()) return saved.trim().slice(0, 80);
    return (hostname() || 'Muse Music Server').slice(0, 80);
  }

  async function buildDiscoveryInfo(req: FastifyRequest, overrides?: { serverName?: string; lanUrl?: string; publicUrl?: string | null }): Promise<ServerDiscoveryInfo> {
    const [serverId, defaultName, savedPublic, remoteMeta, userRow, oidcCfg, jfRes, savedDirect] = await Promise.all([
      getOrCreateServerId(),
      getServerName(),
      getSetting<string>(db, 'publicUrl'),
      getSetting<Partial<StoredRemoteAccessMeta>>(db, 'music.remote.config'),
      db.query<{ n: number }>(`select count(*)::int as n from app_user`),
      getSetting<{ issuer?: string }>(db, 'oidc'),
      db.query(`select 1 from media_server where kind in ('jellyfin', 'emby') limit 1`),
      getSetting<boolean>(db, 'cache.directImages'),
    ]);
    const lanUrl = normalizeHttpOrigin(overrides?.lanUrl) ?? resolveLanBaseUrl(req);
    const effectivePublic = resolveEffectivePublicUrl(remoteMeta, savedPublic);
    const publicUrl = overrides?.publicUrl !== undefined
      ? normalizeHttpOrigin(overrides.publicUrl)
      : normalizeHttpOrigin(effectivePublic || null);
    const directEnabled = Boolean(aggregatorUrl) && (savedDirect ?? (process.env.MUSE_DIRECT_IMAGES === '1'));
    return {
      protocolVersion: MUSIC_PROTOCOL_VERSION,
      serverId,
      serverName: (overrides?.serverName?.trim() || defaultName).slice(0, 80),
      version: APP_VERSION,
      lanUrl,
      publicUrl,
      authRequired: (userRow.rows[0]?.n ?? 0) > 0,
      authMethods: {
        local: true,
        plex: true,
        jellyfin: (jfRes.rowCount ?? 0) > 0,
        oidc: Boolean(oidcCfg?.issuer),
      },
      imageCdn: {
        enabled: directEnabled,
        aggregatorUrl: directEnabled ? (aggregatorUrl ?? null) : null,
        webpSupported: true,
      },
    };
  }

  async function issueDeviceSession(
    client: pg.PoolClient,
    req: FastifyRequest,
    opts: {
      user: User | null;
      ownerKey: string;
      clientDeviceId: string;
      deviceName: string;
      platform: MobilePlatform;
      appVersion?: string | null;
      lanUrl?: string;
      publicUrl?: string | null;
      serverName?: string;
      /** The signed-in app whose code this device used, if one made it: this device ends when that one does. */
      pairedBy?: string | null;
    },
  ): Promise<MobileAuthSessionResponse> {
    // Revoke any previous active session for the same (owner_key, client_device_id) so re-pairing stays 1:1.
    const prev = await client.query<{ id: string; access_token_hash: string }>(
      `update mobile_device set revoked_at = now()
        where owner_key = $1 and client_device_id = $2 and revoked_at is null
        returning id, access_token_hash`,
      [opts.ownerKey, opts.clientDeviceId],
    );
    for (const r of prev.rows) {
      authEvents.emit('session-revoked', r.access_token_hash);
    }
    await endPairedStreams(client, prev.rows.map((r) => r.id));

    const accessToken = `muse_ma_${randomBytes(32).toString('base64url')}`;
    const refreshToken = `muse_mr_${randomBytes(32).toString('base64url')}`;
    const accessHash = hashToken(accessToken);
    const refreshHash = hashToken(refreshToken);

    const { rows: [inserted] } = await client.query<{
      id: string;
      access_expires_at: string;
      refresh_expires_at: string;
    }>(
      `insert into mobile_device (
         user_id, owner_key, client_device_id, device_name, platform, app_version,
         access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, paired_by
       ) values (
         $1, $2, $3, $4, $5, $6, $7, $8,
         now() + make_interval(days => $9),
         now() + make_interval(days => $10),
         $11
       )
       returning id, access_expires_at, refresh_expires_at`,
      [
        opts.user?.id ?? null,
        opts.ownerKey,
        opts.clientDeviceId,
        opts.deviceName.trim().slice(0, 120),
        opts.platform,
        opts.appVersion?.trim().slice(0, 40) || null,
        accessHash,
        refreshHash,
        ACCESS_TOKEN_TTL_DAYS,
        REFRESH_TOKEN_TTL_DAYS,
        opts.pairedBy ?? null,
      ],
    );

    // An app signing in goes in the sign-in log like a browser does (devices.ts). Through the pool, not this transaction.
    if (opts.user) await recordAuthEvent(db, { userId: opts.user.id, kind: 'sign-in', device: opts.deviceName.trim().slice(0, 120), address: authClientIp(req) });

    const server = await buildDiscoveryInfo(req, {
      serverName: opts.serverName,
      lanUrl: opts.lanUrl,
      publicUrl: opts.publicUrl,
    });

    return {
      protocolVersion: MUSIC_PROTOCOL_VERSION,
      deviceId: inserted!.id,
      clientDeviceId: opts.clientDeviceId,
      deviceName: opts.deviceName.trim().slice(0, 120),
      platform: opts.platform,
      accessToken,
      accessExpiresAt: new Date(inserted!.access_expires_at).toISOString(),
      refreshToken,
      refreshExpiresAt: new Date(inserted!.refresh_expires_at).toISOString(),
      server,
      user: toMobileUser(opts.user),
    };
  }

  // ---------- 1. Public Server Discovery (LAN/WAN Dual-Routing Probe) ----------
  app.get('/api/music/mobile/discovery', async (req) => {
    return buildDiscoveryInfo(req);
  });
  app.get('/api/music/discovery', async (req) => {
    return buildDiscoveryInfo(req);
  });

  // ---------- 2. Mobile Auth: Direct Login, QR Pairing, Rotating Refresh & Device Management ----------
  app.post<{
    Body: {
      username: string;
      password: string;
      clientDeviceId: string;
      deviceName: string;
      platform: MobilePlatform;
      appVersion?: string | null;
    };
  }>('/api/auth/mobile/login', {
    schema: { body: MOBILE_LOGIN_BODY_SCHEMA },
  }, async (req, reply) => {
    if (!checkRateLimit(`login:${clientIpForRateLimit(req)}`)) {
      return reply.code(429).send({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' });
    }
    const { rows: [u] } = await db.query<User & { password_hash: string | null }>(
      `select ${USER_COLS}, password_hash from app_user where lower(username) = lower($1) or lower(email) = lower($1)`,
      [req.body.username.trim()],
    );
    if (!u || !(await checkPassword(req.body.password, u.password_hash))) {
      await recordAuthEvent(db, { userId: u?.id ?? null, kind: 'sign-in-failed', device: req.body.deviceName?.trim().slice(0, 120) || 'App', address: authClientIp(req) });
      return reply.code(401).send({ error: 'Wrong username or password' });
    }
    const user: User = {
      id: u.id,
      username: u.username,
      email: u.email,
      roles: u.roles,
      libraryIds: u.libraryIds,
      avatar: u.avatar,
      ratingCap: u.ratingCap,
      quota: u.quota,
    };
    const client = await db.connect();
    try {
      await client.query('begin');
      const session = await issueDeviceSession(client, req, {
        user,
        ownerKey: user.id,
        clientDeviceId: req.body.clientDeviceId,
        deviceName: req.body.deviceName,
        platform: req.body.platform,
        appVersion: req.body.appVersion,
      });
      await client.query('commit');
      const certificate = await certificatePin();
      return certificate ? { ...session, certificate } : session;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  /** Authenticated Web/Desktop call: creates a 5-minute single-use QR pairing code for the signed-in user. */
  app.post<{
    Body?: { serverName?: string; lanUrl?: string; publicUrl?: string | null } | null;
  }>('/api/music/mobile/pair', {
    schema: { body: MOBILE_PAIR_CREATE_BODY_SCHEMA },
  }, async (req, reply) => {
    // A pairing code signs a phone in for months: the person's own browser session or one of their signed-in apps
    // (each shows on the Devices page and can be signed out there) may make one, an API key or a calendar link may not.
    if (req.user && !isBrowserSession(req) && !req.mobileDeviceId) return reply.code(403).send({ error: 'Pair a device from Muse in a browser or a signed-in app, not with an API key.' });
    const info = await buildDiscoveryInfo(req, {
      serverName: req.body?.serverName,
      lanUrl: req.body?.lanUrl,
      publicUrl: req.body?.publicUrl,
    });
    const code = generatePairingCode();
    const normalizedHash = hashToken(normalizePairingCode(code));
    const ownerKey = req.user?.id ?? 'local';

    // Prune expired codes opportunistically
    await db.query(`delete from mobile_pairing_code where expires_at < now() - interval '1 hour'`).catch(() => undefined);

    const { rows: [row] } = await db.query<{ expires_at: string }>(
      `insert into mobile_pairing_code (
         code_hash, user_id, owner_key, server_name, lan_url, public_url, expires_at, made_by_device
       ) values ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7), $8)
       returning expires_at`,
      [normalizedHash, req.user?.id ?? null, ownerKey, info.serverName, info.lanUrl, info.publicUrl, PAIR_TTL_MINUTES, req.mobileDeviceId ?? null],
    );

    const certificate = await certificatePin();
    const qrUri = buildMobilePairingUri({
      pin: certificate && Buffer.from(certificate.spkiSha256, 'base64').toString('base64url'),
      code,
      lanUrl: info.lanUrl,
      publicUrl: info.publicUrl,
      serverName: info.serverName,
      serverId: info.serverId,
    });

    const out: MobilePairingCreateResponse = {
      protocolVersion: MUSIC_PROTOCOL_VERSION,
      code,
      expiresAt: new Date(row!.expires_at).toISOString(),
      qrUri,
      serverId: info.serverId,
      serverName: info.serverName,
      lanUrl: info.lanUrl,
      publicUrl: info.publicUrl,
      ...(certificate ? { certificate } : {}),
    };
    return reply.code(201).send(out);
  });

  /** Public, rate-limited mobile call: redeems a single-use QR pairing code for scoped Bearer + Refresh tokens. */
  app.post<{
    Body: {
      code: string;
      clientDeviceId: string;
      deviceName: string;
      platform: MobilePlatform;
      appVersion?: string | null;
    };
  }>('/api/auth/mobile/pair/redeem', {
    schema: { body: MOBILE_PAIR_REDEEM_BODY_SCHEMA },
  }, async (req, reply) => {
    if (!checkRateLimit(`pair:${clientIpForRateLimit(req)}`)) {
      return reply.code(429).send({ error: 'Too many pairing attempts. Generate a fresh QR code and try again.' });
    }
    const clean = normalizePairingCode(req.body.code);
    if (clean.length < 6) {
      return reply.code(400).send({ error: 'Invalid pairing code' });
    }
    const codeHash = hashToken(clean);
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [pairRow] } = await client.query<{
        id: string;
        user_id: string | null;
        owner_key: string;
        server_name: string;
        lan_url: string;
        public_url: string | null;
        made_by_device: string | null;
      }>(
        `select id, user_id, owner_key, server_name, lan_url, public_url, made_by_device
           from mobile_pairing_code
          where code_hash = $1 and redeemed_at is null and expires_at > now()
          for update`,
        [codeHash],
      );
      if (!pairRow) {
        await client.query('rollback');
        return reply.code(401).send({ error: 'Pairing code is invalid, expired, or already used' });
      }
      // A code an app made pairs only while that app is still signed in, and never the app itself again: signing the
      // same device in anew ends its earlier sign-in, which would leave the new one tied to nothing. The app's row is
      // locked until this commits, so it cannot be signed out in between and miss the device being made here.
      if (pairRow.made_by_device) {
        const { rows: [maker] } = await client.query<{ owner_key: string; client_device_id: string; revoked_at: string | null }>(
          `select owner_key, client_device_id, revoked_at from mobile_device where id = $1 for update`, [pairRow.made_by_device]);
        if (!maker || maker.revoked_at || (maker.owner_key === pairRow.owner_key && maker.client_device_id === req.body.clientDeviceId)) {
          await client.query('rollback');
          return reply.code(401).send({ error: 'Pairing code is invalid, expired, or already used' });
        }
      }

      let user: User | null = null;
      if (pairRow.user_id) {
        const { rows: [u] } = await client.query<User>(
          `select ${USER_COLS} from app_user where id = $1`,
          [pairRow.user_id],
        );
        if (!u) {
          await client.query('rollback');
          return reply.code(401).send({ error: 'Pairing code user account no longer exists' });
        }
        user = u;
      } else {
        // Ensure an auth-off pairing code created before setup cannot bypass authentication once accounts exist.
        const { rows: [cnt] } = await client.query<{ n: number }>(`select count(*)::int as n from app_user`);
        if ((cnt?.n ?? 0) > 0) {
          await client.query('rollback');
          return reply.code(401).send({ error: 'Authentication is now enabled — generate a fresh pairing code while signed in' });
        }
      }

      const session = await issueDeviceSession(client, req, {
        user,
        ownerKey: pairRow.owner_key,
        clientDeviceId: req.body.clientDeviceId,
        deviceName: req.body.deviceName,
        platform: req.body.platform,
        appVersion: req.body.appVersion,
        lanUrl: pairRow.lan_url,
        publicUrl: pairRow.public_url,
        serverName: pairRow.server_name,
        pairedBy: pairRow.made_by_device,
      });

      await client.query(
        `update mobile_pairing_code set redeemed_at = now(), redeemed_device_id = $2 where id = $1`,
        [pairRow.id, session.deviceId],
      );
      await client.query('commit');
      const certificate = await certificatePin();
      return certificate ? { ...session, certificate } : session;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  /** Public mobile call: rotates refresh + access tokens with replay/theft detection. */
  app.post<{
    Body: { refreshToken: string; deviceName?: string; appVersion?: string | null };
  }>('/api/auth/mobile/refresh', {
    schema: { body: MOBILE_REFRESH_BODY_SCHEMA },
  }, async (req, reply) => {
    const incomingHash = hashToken(req.body.refreshToken.trim());
    const client = await db.connect();
    try {
      await client.query('begin');
      const { rows: [dev] } = await client.query<{
        id: string;
        user_id: string | null;
        owner_key: string;
        client_device_id: string;
        device_name: string;
        platform: MobilePlatform;
        app_version: string | null;
        token_family: string;
        access_token_hash: string;
        refresh_token_hash: string;
        previous_refresh_token_hash: string | null;
        refresh_expires_at: string;
        revoked_at: string | null;
      }>(
        `select * from mobile_device
          where refresh_token_hash = $1 or previous_refresh_token_hash = $1
          for update`,
        [incomingHash],
      );

      if (!dev) {
        await client.query('rollback');
        return reply.code(401).send({ error: 'Invalid refresh token' });
      }

      // Replay detection: reusing an already-rotated refresh token revokes the entire token family!
      if (dev.previous_refresh_token_hash === incomingHash && dev.refresh_token_hash !== incomingHash) {
        const revoked = await client.query<{ access_token_hash: string }>(
          `update mobile_device set revoked_at = now()
            where token_family = $1 and revoked_at is null
            returning access_token_hash`,
          [dev.token_family],
        );
        // Someone else holds this device's tokens: the stream addresses made for its person end too. Only when this
        // ended something: an old token of a device long gone must not be a way to stop someone's playback at will.
        if (dev.user_id && revoked.rowCount) await client.query(`update app_user set links_reset_at = now() where id = $1`, [dev.user_id]);
        await client.query('commit');
        for (const r of revoked.rows) authEvents.emit('session-revoked', r.access_token_hash);
        await endPairedStreams(db, [dev.id]);
        return reply.code(401).send({ error: 'Refresh token reuse detected — device session revoked' });
      }

      if (dev.revoked_at || new Date(dev.refresh_expires_at).getTime() <= Date.now()) {
        await client.query('rollback');
        return reply.code(401).send({ error: 'Device session expired or revoked' });
      }

      let user: User | null = null;
      if (dev.user_id) {
        const { rows: [u] } = await client.query<User>(
          `select ${USER_COLS} from app_user where id = $1`,
          [dev.user_id],
        );
        if (!u) {
          await client.query(`update mobile_device set revoked_at = now() where id = $1`, [dev.id]);
          await client.query('commit');
          authEvents.emit('session-revoked', dev.access_token_hash);
          await endPairedStreams(db, [dev.id]);
          return reply.code(401).send({ error: 'User account no longer exists' });
        }
        user = u;
      } else {
        const { rows: [cnt] } = await client.query<{ n: number }>(`select count(*)::int as n from app_user`);
        if ((cnt?.n ?? 0) > 0) {
          await client.query(`update mobile_device set revoked_at = now() where id = $1`, [dev.id]);
          await client.query('commit');
          authEvents.emit('session-revoked', dev.access_token_hash);
          await endPairedStreams(db, [dev.id]);
          return reply.code(401).send({ error: 'Sign in and re-pair this device now that accounts are enabled' });
        }
      }

      const nextAccess = `muse_ma_${randomBytes(32).toString('base64url')}`;
      const nextRefresh = `muse_mr_${randomBytes(32).toString('base64url')}`;
      const nextAccessHash = hashToken(nextAccess);
      const nextRefreshHash = hashToken(nextRefresh);
      const nextName = req.body.deviceName?.trim().slice(0, 120) || dev.device_name;
      const nextVer = req.body.appVersion !== undefined ? (req.body.appVersion?.trim().slice(0, 40) || null) : dev.app_version;

      const { rows: [updated] } = await client.query<{ access_expires_at: string; refresh_expires_at: string }>(
        `update mobile_device
            set access_token_hash = $2,
                refresh_token_hash = $3,
                previous_refresh_token_hash = $4,
                device_name = $5,
                app_version = $6,
                access_expires_at = now() + make_interval(days => $7),
                refresh_expires_at = now() + make_interval(days => $8),
                last_seen_at = now()
          where id = $1
          returning access_expires_at, refresh_expires_at`,
        [dev.id, nextAccessHash, nextRefreshHash, dev.refresh_token_hash, nextName, nextVer, ACCESS_TOKEN_TTL_DAYS, REFRESH_TOKEN_TTL_DAYS],
      );
      await client.query('commit');
      authEvents.emit('session-revoked', dev.access_token_hash);

      const server = await buildDiscoveryInfo(req);
      const out: MobileAuthSessionResponse = {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        deviceId: dev.id,
        clientDeviceId: dev.client_device_id,
        deviceName: nextName,
        platform: dev.platform,
        accessToken: nextAccess,
        accessExpiresAt: new Date(updated!.access_expires_at).toISOString(),
        refreshToken: nextRefresh,
        refreshExpiresAt: new Date(updated!.refresh_expires_at).toISOString(),
        server,
        user: toMobileUser(user),
      };
      return out;
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  app.get<{ Querystring: { all?: string } }>('/api/music/mobile/devices', async (req) => {
    const ownerKey = req.user?.id ?? 'local';
    const showAll = req.query.all === '1' && (!req.user || can(req.user, 'admin'));
    const { rows } = await db.query<{
      id: string;
      client_device_id: string;
      device_name: string;
      platform: MobilePlatform;
      app_version: string | null;
      last_seen_at: string;
      created_at: string;
      access_expires_at: string;
      refresh_expires_at: string;
      revoked_at: string | null;
    }>(
      showAll
        ? `select id, client_device_id, device_name, platform, app_version, last_seen_at, created_at, access_expires_at, refresh_expires_at, revoked_at
             from mobile_device
            where revoked_at is null
            order by last_seen_at desc
            limit 100`
        : `select id, client_device_id, device_name, platform, app_version, last_seen_at, created_at, access_expires_at, refresh_expires_at, revoked_at
             from mobile_device
            where owner_key = $1 and revoked_at is null
            order by last_seen_at desc
            limit 100`,
      showAll ? [] : [ownerKey],
    );
    const devices: MobileDeviceSummary[] = rows.map((r) => ({
      id: r.id,
      clientDeviceId: r.client_device_id,
      deviceName: r.device_name,
      platform: r.platform,
      appVersion: r.app_version,
      lastSeenAt: new Date(r.last_seen_at).toISOString(),
      createdAt: new Date(r.created_at).toISOString(),
      accessExpiresAt: new Date(r.access_expires_at).toISOString(),
      refreshExpiresAt: new Date(r.refresh_expires_at).toISOString(),
      revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
      isCurrent: req.mobileDeviceId === r.id,
    }));
    return { devices };
  });

  app.delete<{ Params: { id: string } }>('/api/music/mobile/devices/:id', {
    schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } },
  }, async (req, reply) => {
    const ownerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const { rows: [dev] } = await db.query<{ id: string; owner_key: string; access_token_hash: string }>(
      `select id, owner_key, access_token_hash from mobile_device where id = $1`,
      [req.params.id],
    );
    if (!dev) return reply.code(404).send({ error: 'Mobile device not found' });
    if (dev.owner_key !== ownerKey && !isAdmin) {
      return reply.code(403).send({ error: 'Not allowed to revoke another user’s device' });
    }
    const { rows: [gone] } = await db.query<{ user_id: string | null; device_name: string }>(`update mobile_device set revoked_at = now() where id = $1 and revoked_at is null returning user_id, device_name`, [dev.id]);
    authEvents.emit('session-revoked', dev.access_token_hash);
    await endPairedStreams(db, [dev.id]);
    if (gone?.user_id) {
      await revokeLeftovers(db, [gone.user_id]);
      await recordAuthEvent(db, { userId: gone.user_id, kind: 'signed-out', device: gone.device_name, address: null });
    }
    return { ok: true };
  });

  // ---------- 3. Cursor-Based Delta Sync (`GET /api/music/sync`) ----------
  app.get<{ Querystring: { cursor?: string; limit?: string } }>('/api/music/sync', {
    schema: { querystring: SYNC_QUERY_SCHEMA },
  }, async (req, reply) => {
    const limit = Math.max(10, Math.min(500, Number(req.query.limit || 250)));
    const parsed = req.query.cursor ? decodeCursor(req.query.cursor) : null;
    if (req.query.cursor && !parsed) {
      return reply.code(400).send({ error: 'Invalid sync cursor' });
    }

    const ownerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const serverId = await getOrCreateServerId();
    const streamable = streamableAudioSql('f');

    const { rows: [clock] } = await db.query<{ now: string; max_seq: string }>(
      `select now() as now, coalesce((select max(seq) from music_sync_tombstone), 0)::text as max_seq`,
    );
    const serverNow = new Date(clock!.now).toISOString();
    const maxTombstoneSeq = Number(clock!.max_seq);

    const tracks: SyncTrackDto[] = [];
    const albums: SyncAlbumDto[] = [];
    const artists: SyncArtistDto[] = [];
    const playlists: SyncPlaylistDto[] = [];
    const likes: SyncLikeDto[] = [];
    const radioStations: SyncRadioStationDto[] = [];
    const lyricOffsets: SyncLyricOffsetDto[] = [];
    const tombstones: SyncTombstoneDto[] = [];

    const queryTracks = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds: string[] = [
        `w.kind in ('album', 'track')`,
        `w.added_at is not null`,
        `w.status = 'active'`,
        streamable,
      ];
      const params: unknown[] = [];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`greatest(f.imported_at, coalesce(f.mtime, f.imported_at), w.updated_at, coalesce(aa.analyzed_at, f.imported_at)) >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`f.id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const { rows } = await db.query<{
        file_id: string;
        work_id: string;
        unit_id: string | null;
        mbid: string | null;
        album_mbid: string | null;
        artist_mbid: string | null;
        title: string;
        artist_name: string;
        album_title: string | null;
        year: number | null;
        disc_number: number | null;
        track_number: number | null;
        cover_url: string | null;
        duration_ms: number | null;
        size_bytes: string;
        audio_format: string | null;
        bit_depth: number | null;
        sample_rate_khz: number | null;
        bitrate_kbps: number | null;
        lossless: boolean;
        hi_res: boolean;
        genres: string[] | null;
        added_at: string | null;
        updated_at: string;
        track_lufs: number | null;
        track_peak_db: number | null;
        track_gain_db: number | null;
        album_lufs: number | null;
        album_gain_db: number | null;
        album_peak_db: number | null;
        loudness_range: number | null;
        bpm: number | null;
        musical_key: string | null;
        intro_end_sec: number | null;
        outro_start_sec: number | null;
        duration_sec: number | null;
        waveform_peaks: number[] | null;
        analyzed_at: string | null;
      }>(
        `select f.id as file_id, f.work_id, f.unit_ids[1] as unit_id,
                nullif(u.metadata->>'mbid', '') as mbid,
                coalesce(e.value, nullif(w.metadata->>'albumMbid', '')) as album_mbid,
                nullif(w.metadata->>'artistMbid', '') as artist_mbid,
                coalesce(u.title, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
                coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end as album_title,
                w.year,
                case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end as disc_number,
                case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end as track_number,
                nullif(w.metadata->>'poster_path', '') as cover_url,
                coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms,
                f.size::text as size_bytes,
                nullif(coalesce(f.facts->'mediaInfo'->>'musicFormat', f.facts->>'format'), '') as audio_format,
                ${BIT_DEPTH_SQL} as bit_depth,
                ${SAMPLE_RATE_SQL} as sample_rate_khz,
                ${BITRATE_SQL} as bitrate_kbps,
                ${LOSSLESS_SQL} as lossless,
                ${HIRES_SQL} as hi_res,
                array(select jsonb_array_elements_text(coalesce(w.metadata->'genres', '[]'::jsonb))) as genres,
                w.added_at,
                greatest(f.imported_at, coalesce(f.mtime, f.imported_at), w.updated_at, coalesce(aa.analyzed_at, f.imported_at)) as updated_at,
                aa.track_lufs, aa.track_peak_db, aa.track_gain_db, aa.album_lufs, aa.album_gain_db,
                aa.album_peak_db, aa.loudness_range, aa.bpm, aa.musical_key, aa.intro_end_sec,
                aa.outro_start_sec, aa.duration_sec, aa.waveform_peaks, aa.analyzed_at
           from file f
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
           left join audio_analysis aa on aa.file_id = f.id
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where ${conds.join(' and ')}
          order by f.id::text asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        tracks.push({
          fileId: r.file_id,
          workId: r.work_id,
          unitId: r.unit_id,
          mbid: r.mbid,
          albumMbid: r.album_mbid,
          artistMbid: r.artist_mbid,
          title: r.title,
          artistName: r.artist_name,
          albumTitle: r.album_title,
          year: r.year,
          discNumber: r.disc_number,
          trackNumber: r.track_number,
          coverUrl: resolveCover(r.cover_url, r.album_mbid),
          durationMs: r.duration_ms,
          sizeBytes: Number(r.size_bytes) || 0,
          audioFormat: r.audio_format,
          bitDepth: r.bit_depth,
          sampleRateKhz: r.sample_rate_khz,
          bitrateKbps: r.bitrate_kbps,
          lossless: Boolean(r.lossless),
          hiRes: Boolean(r.hi_res),
          genres: Array.isArray(r.genres) ? r.genres : [],
          addedAt: r.added_at ? new Date(r.added_at).toISOString() : null,
          updatedAt: new Date(r.updated_at).toISOString(),
          streamPath: `/api/music/stream/${r.file_id}`,
          analysis: r.analyzed_at
            ? {
                trackLufs: r.track_lufs,
                trackPeakDb: r.track_peak_db,
                trackGainDb: r.track_gain_db,
                albumLufs: r.album_lufs,
                albumGainDb: r.album_gain_db,
                albumPeakDb: r.album_peak_db,
                loudnessRange: r.loudness_range,
                bpm: r.bpm,
                musicalKey: r.musical_key,
                introEndSec: r.intro_end_sec,
                outroStartSec: r.outro_start_sec,
                durationSec: r.duration_sec,
                waveformPeaks: r.waveform_peaks,
                analyzedAt: new Date(r.analyzed_at).toISOString(),
              }
            : null,
        });
      }
      return { more, lastId: slice.at(-1)?.file_id ?? null };
    };

    const queryAlbums = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds = [`w.kind = 'album'`, `w.added_at is not null`, `w.status = 'active'`];
      const params: unknown[] = [];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`w.updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`w.id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const { rows } = await db.query<{
        id: string;
        mbid: string | null;
        artist_mbid: string | null;
        title: string;
        artist_name: string;
        year: number | null;
        cover_url: string | null;
        track_count: number;
        genres: string[] | null;
        added_at: string | null;
        updated_at: string;
      }>(
        `select w.id, e.value as mbid, nullif(w.metadata->>'artistMbid', '') as artist_mbid,
                w.title, coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                w.year, nullif(w.metadata->>'poster_path', '') as cover_url,
                coalesce((select count(*)::int from file f where f.work_id = w.id and ${streamable}), 0) as track_count,
                array(select jsonb_array_elements_text(coalesce(w.metadata->'genres', '[]'::jsonb))) as genres,
                w.added_at, w.updated_at
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where ${conds.join(' and ')}
          order by w.id::text asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        albums.push({
          workId: r.id,
          mbid: r.mbid,
          artistMbid: r.artist_mbid,
          title: r.title,
          artistName: r.artist_name,
          year: r.year,
          coverUrl: resolveCover(r.cover_url, r.mbid),
          trackCount: r.track_count,
          genres: Array.isArray(r.genres) ? r.genres : [],
          addedAt: r.added_at ? new Date(r.added_at).toISOString() : null,
          updatedAt: new Date(r.updated_at).toISOString(),
        });
      }
      return { more, lastId: slice.at(-1)?.id ?? null };
    };

    const queryArtists = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds = [`w.kind = 'artist'`, `w.added_at is not null`, `w.status = 'active'`];
      const params: unknown[] = [];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`w.updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`w.id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const { rows } = await db.query<{
        id: string;
        mbid: string | null;
        title: string;
        cover_url: string | null;
        album_count: number;
        genres: string[] | null;
        added_at: string | null;
        updated_at: string;
      }>(
        `select w.id, e.value as mbid, w.title,
                nullif(w.metadata->>'poster_path', '') as cover_url,
                coalesce((
                  select count(*)::int from work a
                   where a.kind = 'album' and a.added_at is not null and a.status = 'active'
                     and (lower(coalesce(a.metadata->>'artistName', '')) = lower(w.title)
                          or (e.value is not null and a.metadata->>'artistMbid' = e.value))
                ), 0) as album_count,
                array(select jsonb_array_elements_text(coalesce(w.metadata->'genres', '[]'::jsonb))) as genres,
                w.added_at, w.updated_at
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'artist' and status = 'current' limit 1
           ) e on true
          where ${conds.join(' and ')}
          order by w.id::text asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        artists.push({
          workId: r.id,
          mbid: r.mbid,
          name: r.title,
          coverUrl: r.cover_url,
          albumCount: r.album_count,
          genres: Array.isArray(r.genres) ? r.genres : [],
          addedAt: r.added_at ? new Date(r.added_at).toISOString() : null,
          updatedAt: new Date(r.updated_at).toISOString(),
        });
      }
      return { more, lastId: slice.at(-1)?.id ?? null };
    };

    const queryPlaylists = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds: string[] = [];
      const params: unknown[] = [];
      if (!isAdmin && req.user) {
        params.push(req.user.id);
        conds.push(`(p.is_shared = true or p.owner_id = $${params.length} or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $${params.length}))`);
      }
      if (opts.since) {
        params.push(opts.since);
        conds.push(`p.updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`p.id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const whereSql = conds.length ? `where ${conds.join(' and ')}` : '';
      const { rows } = await db.query<{
        id: string;
        title: string;
        description: string | null;
        cover_url: string | null;
        pinned: boolean;
        folder_name: string | null;
        collaborative: boolean;
        is_shared: boolean;
        updated_at: string;
      }>(
        `select p.id, p.title, p.description, p.cover_url, p.pinned, p.folder_name, p.collaborative, p.is_shared, p.updated_at
           from music_playlist p
          ${whereSql}
          order by p.id::text asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      if (slice.length) {
        const ids = slice.map((p) => p.id);
        const { rows: tRows } = await db.query<{
          id: string;
          playlist_id: string;
          position: number;
          file_id: string | null;
          work_id: string | null;
          mbid: string | null;
          album_mbid: string | null;
          title: string;
          artist_name: string;
          album_title: string | null;
          cover_url: string | null;
          duration_ms: number | null;
          added_at: string;
        }>(
          `select id, playlist_id, position, file_id, work_id, mbid, album_mbid, title, artist_name, album_title, cover_url, duration_ms, added_at
             from music_playlist_track
            where playlist_id = any($1::uuid[])
            order by playlist_id asc, position asc, added_at asc`,
          [ids],
        );
        const byPl = new Map<string, SyncPlaylistTrackDto[]>();
        for (const tr of tRows) {
          const arr = byPl.get(tr.playlist_id) ?? [];
          arr.push({
            id: tr.id,
            position: tr.position,
            fileId: tr.file_id,
            workId: tr.work_id,
            mbid: tr.mbid,
            albumMbid: tr.album_mbid,
            title: tr.title,
            artistName: tr.artist_name,
            albumTitle: tr.album_title,
            coverUrl: resolveCover(tr.cover_url, tr.album_mbid),
            durationMs: tr.duration_ms,
            addedAt: new Date(tr.added_at).toISOString(),
          });
          byPl.set(tr.playlist_id, arr);
        }
        for (const p of slice) {
          const ptracks = byPl.get(p.id) ?? [];
          playlists.push({
            id: p.id,
            title: p.title,
            description: p.description,
            coverUrl: p.cover_url ?? ptracks[0]?.coverUrl ?? null,
            pinned: p.pinned,
            folderName: p.folder_name,
            collaborative: p.collaborative,
            isShared: p.is_shared,
            trackCount: ptracks.length,
            tracks: ptracks,
            updatedAt: new Date(p.updated_at).toISOString(),
          });
        }
      }
      return { more, lastId: slice.at(-1)?.id ?? null };
    };

    const queryLikes = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds = [`owner_key = $1`];
      const params: unknown[] = [ownerKey];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`(kind || ':' || target_id) > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const { rows } = await db.query<{
        kind: 'track' | 'album' | 'artist' | 'playlist';
        target_id: string;
        rating: number | null;
        title: string;
        artist_name: string | null;
        album_title: string | null;
        cover_url: string | null;
        file_id: string | null;
        work_id: string | null;
        mbid: string | null;
        album_mbid: string | null;
        duration_ms: number | null;
        created_at: string;
        updated_at: string;
      }>(
        `select kind, target_id, rating, title, artist_name, album_title, cover_url, file_id, work_id, mbid, album_mbid, duration_ms, created_at, updated_at
           from music_like
          where ${conds.join(' and ')}
          order by (kind || ':' || target_id) asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        likes.push({
          kind: r.kind,
          targetId: r.target_id,
          rating: r.rating,
          title: r.title,
          artistName: r.artist_name,
          albumTitle: r.album_title,
          coverUrl: resolveCover(r.cover_url, r.album_mbid),
          fileId: r.file_id,
          workId: r.work_id,
          mbid: r.mbid,
          albumMbid: r.album_mbid,
          durationMs: r.duration_ms,
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
        });
      }
      const last = slice.at(-1);
      return { more, lastId: last ? `${last.kind}:${last.target_id}` : null };
    };

    const queryRadio = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds = [`(user_id = $1 or user_id = 'local')`];
      const params: unknown[] = [ownerKey];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const { rows } = await db.query<{
        id: string;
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
        updated_at: string;
      }>(
        `select id, station_uuid, name, stream_url, homepage, favicon, country, language, tags, codec, bitrate, created_at, updated_at
           from music_radio_station
          where ${conds.join(' and ')}
          order by id::text asc
          limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        radioStations.push({
          id: r.id,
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
          createdAt: new Date(r.created_at).toISOString(),
          updatedAt: new Date(r.updated_at).toISOString(),
        });
      }
      return { more, lastId: slice.at(-1)?.id ?? null };
    };

    const queryOffsets = async (opts: { since?: string; afterId?: string | null; cap: number }) => {
      const conds: string[] = [];
      const params: unknown[] = [];
      if (opts.since) {
        params.push(opts.since);
        conds.push(`updated_at >= $${params.length}::timestamptz`);
      }
      if (opts.afterId) {
        params.push(opts.afterId);
        conds.push(`file_id::text > $${params.length}`);
      }
      params.push(opts.cap + 1);
      const whereSql = conds.length ? `where ${conds.join(' and ')}` : '';
      const { rows } = await db.query<{ file_id: string; offset_ms: number; updated_at: string }>(
        `select file_id, offset_ms, updated_at from music_lyric_offset ${whereSql} order by file_id::text asc limit $${params.length}`,
        params,
      );
      const more = rows.length > opts.cap;
      const slice = more ? rows.slice(0, opts.cap) : rows;
      for (const r of slice) {
        lyricOffsets.push({
          fileId: r.file_id,
          offsetMs: r.offset_ms,
          updatedAt: new Date(r.updated_at).toISOString(),
        });
      }
      return { more, lastId: slice.at(-1)?.file_id ?? null };
    };

    // Case A: Incremental Delta Sync (fully paginated across stages + tombstones so large imports never drop rows)
    if (parsed?.mode === 'delta') {
      const untilAt = parsed.until ?? serverNow;
      let deltaStageIdx = parsed.stage === 'tombstones'
        ? SYNC_STAGES.length
        : (parsed.stage ? SYNC_STAGES.indexOf(parsed.stage) : 0);
      let deltaAfterId: string | null = parsed.afterId ?? null;
      let deltaRemaining = limit;
      let hasMore = false;
      let nextStage: SyncStage | 'tombstones' | undefined;
      let nextAfterId: string | null = null;

      while (deltaStageIdx < SYNC_STAGES.length && deltaRemaining > 0) {
        const stage = SYNC_STAGES[deltaStageIdx]!;
        let res: { more: boolean; lastId: string | null };
        if (stage === 'tracks') res = await queryTracks({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });
        else if (stage === 'albums') res = await queryAlbums({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });
        else if (stage === 'artists') res = await queryArtists({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });
        else if (stage === 'playlists') res = await queryPlaylists({ since: parsed.since, afterId: deltaAfterId, cap: Math.min(deltaRemaining, 100) });
        else if (stage === 'likes') res = await queryLikes({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });
        else if (stage === 'radio') res = await queryRadio({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });
        else res = await queryOffsets({ since: parsed.since, afterId: deltaAfterId, cap: deltaRemaining });

        const countAdded = tracks.length + albums.length + artists.length + playlists.length + likes.length + radioStations.length + lyricOffsets.length;
        deltaRemaining = Math.max(0, limit - countAdded);

        if (res.more) {
          hasMore = true;
          nextStage = stage;
          nextAfterId = res.lastId;
          break;
        }
        deltaStageIdx += 1;
        deltaAfterId = null;
        if (deltaRemaining === 0 && deltaStageIdx < SYNC_STAGES.length) {
          hasMore = true;
          nextStage = SYNC_STAGES[deltaStageIdx]!;
          nextAfterId = null;
          break;
        }
      }

      let nextTombstoneSeq = parsed.tombstoneSeq;
      if (!hasMore && deltaRemaining > 0) {
        const { rows: tRows } = await db.query<{
          seq: string;
          entity_type: SyncEntityType;
          entity_id: string;
          deleted_at: string;
        }>(
          `select seq::text, entity_type, entity_id, deleted_at
             from music_sync_tombstone
            where seq > $1
              and (owner_key is null or owner_key = $2 or (entity_type = 'radio' and owner_key = 'local'))
            order by seq asc
            limit $3`,
          [parsed.tombstoneSeq, ownerKey, deltaRemaining + 1],
        );
        const moreTombstones = tRows.length > deltaRemaining;
        const tSlice = moreTombstones ? tRows.slice(0, deltaRemaining) : tRows;
        for (const r of tSlice) {
          tombstones.push({
            seq: Number(r.seq),
            entityType: r.entity_type,
            entityId: r.entity_id,
            deletedAt: new Date(r.deleted_at).toISOString(),
          });
        }
        if (moreTombstones) {
          hasMore = true;
          nextStage = 'tombstones';
          nextTombstoneSeq = Number(tSlice.at(-1)!.seq);
        } else {
          nextTombstoneSeq = Math.max(parsed.tombstoneSeq, maxTombstoneSeq);
        }
      } else if (!hasMore && deltaRemaining === 0) {
        // Reached limit right at end of entity stages; check tombstones on next page
        const { rows: [hasT] } = await db.query<{ n: number }>(
          `select 1 as n from music_sync_tombstone
            where seq > $1
              and (owner_key is null or owner_key = $2 or (entity_type = 'radio' and owner_key = 'local'))
            limit 1`,
          [parsed.tombstoneSeq, ownerKey],
        );
        if (hasT) {
          hasMore = true;
          nextStage = 'tombstones';
        } else {
          nextTombstoneSeq = Math.max(parsed.tombstoneSeq, maxTombstoneSeq);
        }
      }

      const nextCursor = hasMore
        ? encodeCursor({
            v: 1,
            mode: 'delta',
            since: parsed.since,
            until: untilAt,
            tombstoneSeq: nextTombstoneSeq,
            stage: nextStage,
            afterId: nextAfterId,
          })
        : encodeCursor({
            v: 1,
            mode: 'delta',
            since: untilAt,
            tombstoneSeq: nextTombstoneSeq,
          });

      const out: MusicDeltaSyncResponse = {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        serverId,
        mode: 'delta',
        cursor: req.query.cursor ?? null,
        nextCursor,
        hasMore,
        syncedAt: serverNow,
        tracks,
        albums,
        artists,
        playlists,
        likes,
        radioStations,
        lyricOffsets,
        tombstones,
      };
      return out;
    }

    // Case B: Full Cold-Start Paginated Sync (filling up to `limit` records across stages)
    const snapshotAt = parsed?.mode === 'full' ? parsed.snapshotAt : serverNow;
    const baseTombstoneSeq = parsed?.mode === 'full' ? parsed.tombstoneSeq : maxTombstoneSeq;
    let stageIdx = parsed?.mode === 'full' ? SYNC_STAGES.indexOf(parsed.stage) : 0;
    let afterId: string | null = parsed?.mode === 'full' ? parsed.afterId : null;
    let remaining = limit;
    let hasMore = false;
    let nextStage: SyncStage = SYNC_STAGES[stageIdx] ?? 'tracks';
    let nextAfterId: string | null = afterId;

    while (stageIdx < SYNC_STAGES.length && remaining > 0) {
      const stage = SYNC_STAGES[stageIdx]!;
      let res: { more: boolean; lastId: string | null };
      if (stage === 'tracks') res = await queryTracks({ afterId, cap: remaining });
      else if (stage === 'albums') res = await queryAlbums({ afterId, cap: remaining });
      else if (stage === 'artists') res = await queryArtists({ afterId, cap: remaining });
      else if (stage === 'playlists') res = await queryPlaylists({ afterId, cap: Math.min(remaining, 100) });
      else if (stage === 'likes') res = await queryLikes({ afterId, cap: remaining });
      else if (stage === 'radio') res = await queryRadio({ afterId, cap: remaining });
      else res = await queryOffsets({ afterId, cap: remaining });

      const countAdded = tracks.length + albums.length + artists.length + playlists.length + likes.length + radioStations.length + lyricOffsets.length;
      remaining = Math.max(0, limit - countAdded);

      if (res.more) {
        hasMore = true;
        nextStage = stage;
        nextAfterId = res.lastId;
        break;
      }
      stageIdx += 1;
      afterId = null;
      if (remaining === 0 && stageIdx < SYNC_STAGES.length) {
        hasMore = true;
        nextStage = SYNC_STAGES[stageIdx]!;
        nextAfterId = null;
        break;
      }
    }

    const nextCursor = hasMore
      ? encodeCursor({ v: 1, mode: 'full', snapshotAt, tombstoneSeq: baseTombstoneSeq, stage: nextStage, afterId: nextAfterId })
      : encodeCursor({ v: 1, mode: 'delta', since: snapshotAt, tombstoneSeq: baseTombstoneSeq });

    const out: MusicDeltaSyncResponse = {
      protocolVersion: MUSIC_PROTOCOL_VERSION,
      serverId,
      mode: 'full',
      cursor: req.query.cursor ?? null,
      nextCursor,
      hasMore,
      syncedAt: serverNow,
      tracks,
      albums,
      artists,
      playlists,
      likes,
      radioStations,
      lyricOffsets,
      tombstones,
    };
    return out;
  });

  // ---------- 4. Batch Offline Manifest Planner (`POST /api/music/offline/manifest/batch`) ----------
  app.post<{ Body: BatchOfflineManifestRequest }>('/api/music/offline/manifest/batch', {
    schema: { body: BATCH_OFFLINE_MANIFEST_BODY_SCHEMA },
  }, async (req) => {
    const profile: MobileStreamProfile = req.body.profile ?? 'high';
    const format: MobileAudioFormat | undefined = req.body.format;
    const ownerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const streamable = streamableAudioSql('f');

    type RawOfflineRow = {
      file_id: string;
      work_id: string;
      size: string;
      facts: Record<string, unknown> | null;
      title: string;
      artist_name: string;
      album_title: string | null;
      cover_url: string | null;
      album_mbid: string | null;
      duration_ms: number | null;
    };

    const bundles: BatchOfflineManifestBundleDto[] = [];
    const missingBundles: BatchOfflineManifestResponse['missingBundles'] = [];
    const uniqueById = new Map<string, OfflineTrackAssetDto>();

    const toAsset = (r: RawOfflineRow): OfflineTrackAssetDto => {
      const facts = r.facts ?? {};
      const mi = (facts.mediaInfo && typeof facts.mediaInfo === 'object' ? facts.mediaInfo : {}) as Record<string, unknown>;
      const rawSize = Number(r.size) || 0;
      const sizeBytes = estimateBytes(rawSize, r.duration_ms, profile);
      const coverUrl = resolveCover(r.cover_url, r.album_mbid);
      const asset: OfflineTrackAssetDto = {
        fileId: r.file_id,
        workId: r.work_id,
        title: r.title,
        artist: r.artist_name,
        album: r.album_title,
        coverUrl,
        durationMs: r.duration_ms,
        sizeBytes,
        etag: `${r.file_id}:${profile}:${format ?? 'default'}:${rawSize}`,
        audioFormat: typeof mi.musicFormat === 'string' ? mi.musicFormat : (typeof facts.format === 'string' ? facts.format : null),
        bitDepth: typeof mi.audioBitDepth === 'number' ? mi.audioBitDepth : (typeof facts.bitDepth === 'number' ? facts.bitDepth : null),
        sampleRateKhz: typeof mi.audioSampleRateKhz === 'number' ? mi.audioSampleRateKhz : null,
        bitrateKbps: typeof mi.bitrateKbps === 'number' ? mi.bitrateKbps : null,
        streamUrl: buildStreamUrl(r.file_id, profile, format),
        audioMetaUrl: `/api/music/tracks/${encodeURIComponent(r.file_id)}/audio-meta`,
        lyricsUrl: buildLyricsUrl(r.artist_name, r.title, r.file_id),
      };
      if (!uniqueById.has(asset.fileId)) uniqueById.set(asset.fileId, asset);
      return asset;
    };

    for (const item of req.body.items) {
      if (item.kind === 'liked') {
        const { rows } = await db.query<RawOfflineRow>(
          `select f.id as file_id, f.work_id, f.size::text as size, f.facts,
                  coalesce(ml.title, u.title, w.title) as title,
                  coalesce(ml.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                  coalesce(ml.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
                  coalesce(ml.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                  coalesce(ml.album_mbid, e.value, nullif(w.metadata->>'albumMbid', '')) as album_mbid,
                  coalesce(ml.duration_ms, (u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms
             from music_like ml
             join file f on f.id = ml.file_id
             join work w on w.id = f.work_id
             left join unit u on u.id = f.unit_ids[1]
             left join lateral (
               select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
             ) e on true
            where ml.owner_key = $1 and ml.kind = 'track' and ml.file_id is not null
              and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
              and ${streamable}
            order by ml.created_at desc
            limit 500`,
          [ownerKey],
        );
        const assets = rows.map(toAsset);
        bundles.push({
          bundleKey: 'liked',
          kind: 'liked',
          title: 'Liked Songs',
          subtitle: 'Your hearted tracks',
          coverUrl: assets[0]?.coverUrl ?? null,
          totalTracks: assets.length,
          totalBytesEstimate: assets.reduce((s, a) => s + a.sizeBytes, 0),
          fileIds: assets.map((a) => a.fileId),
        });
      } else if (item.kind === 'playlist') {
        if (!item.id) {
          missingBundles.push({ ...item, reason: 'Playlist id is required' });
          continue;
        }
        const { rows: [pl] } = await db.query<{ id: string; title: string; owner_id: string | null; is_shared: boolean; owner_name: string | null }>(
          `select p.id, p.title, p.owner_id, p.is_shared, u.username as owner_name
             from music_playlist p left join app_user u on u.id = p.owner_id
            where p.id = $1`,
          [item.id],
        );
        if (!pl) {
          missingBundles.push({ ...item, reason: 'Playlist not found' });
          continue;
        }
        if (!isAdmin && req.user && !pl.is_shared && pl.owner_id !== req.user.id) {
          const { rows: [mem] } = await db.query<{ user_id: string }>(
            `select user_id from music_playlist_member where playlist_id = $1 and user_id = $2`,
            [pl.id, req.user.id],
          );
          if (!mem) {
            missingBundles.push({ ...item, reason: 'Not allowed to access this private playlist' });
            continue;
          }
        }
        const { rows } = await db.query<RawOfflineRow>(
          `select f.id as file_id, f.work_id, f.size::text as size, f.facts,
                  coalesce(t.title, u.title, w.title) as title,
                  coalesce(t.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                  coalesce(t.album_title, case when w.kind = 'album' then w.title else w.metadata->>'albumTitle' end) as album_title,
                  coalesce(t.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                  coalesce(t.album_mbid, e.value, nullif(w.metadata->>'albumMbid', '')) as album_mbid,
                  coalesce(t.duration_ms, (u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms
             from music_playlist_track t
             join file f on f.id = t.file_id
             join work w on w.id = f.work_id
             left join unit u on u.id = f.unit_ids[1]
             left join lateral (
               select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
             ) e on true
            where t.playlist_id = $1 and t.file_id is not null
              and w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active'
              and ${streamable}
            order by t.position asc, t.added_at asc
            limit 500`,
          [pl.id],
        );
        const assets = rows.map(toAsset);
        bundles.push({
          bundleKey: `playlist:${pl.id}`,
          kind: 'playlist',
          title: pl.title,
          subtitle: pl.owner_name ? `Playlist by ${pl.owner_name}` : 'Playlist',
          coverUrl: assets[0]?.coverUrl ?? null,
          totalTracks: assets.length,
          totalBytesEstimate: assets.reduce((s, a) => s + a.sizeBytes, 0),
          fileIds: assets.map((a) => a.fileId),
        });
      } else {
        if (!item.id && !item.mbid) {
          missingBundles.push({ ...item, reason: 'Album id or mbid is required' });
          continue;
        }
        const { rows: [album] } = item.id
          ? await db.query<{ id: string; title: string; artist_name: string | null; cover_url: string | null; mbid: string | null }>(
              `select w.id, w.title, w.metadata->>'artistName' as artist_name,
                      nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid
                 from work w
                 left join lateral (
                   select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
                 ) e on true
                where w.id = $1 and w.kind = 'album' and w.added_at is not null and w.status = 'active'`,
              [item.id],
            )
          : await db.query<{ id: string; title: string; artist_name: string | null; cover_url: string | null; mbid: string | null }>(
              `select w.id, w.title, w.metadata->>'artistName' as artist_name,
                      nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid
                 from external_id e join work w on w.id = e.work_id
                where e.provider = 'musicbrainz' and e.namespace = 'release_group' and e.status = 'current' and lower(e.value) = lower($1)
                  and w.kind = 'album' and w.added_at is not null and w.status = 'active'
                limit 1`,
              [item.mbid!],
            );
        if (!album) {
          missingBundles.push({ ...item, reason: 'Album not found in library' });
          continue;
        }
        const albumCover = resolveCover(album.cover_url, album.mbid);
        const { rows } = await db.query<RawOfflineRow>(
          `select f.id as file_id, f.work_id, f.size::text as size, f.facts,
                  coalesce(u.title, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
                  coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                  w.title as album_title,
                  $2::text as cover_url,
                  $3::text as album_mbid,
                  (u.metadata->>'lengthMs')::int as duration_ms
             from file f
             join work w on w.id = f.work_id
             left join unit u on u.id = f.unit_ids[1]
            where f.work_id = $1 and ${streamable}
            order by
              coalesce(case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end, 1) asc,
              coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 9999) asc,
              f.path asc
            limit 500`,
          [album.id, albumCover, album.mbid],
        );
        const assets = rows.map(toAsset);
        bundles.push({
          bundleKey: `album:${album.mbid ?? album.id}`,
          kind: 'album',
          title: album.title,
          subtitle: album.artist_name ?? 'Album',
          coverUrl: albumCover,
          totalTracks: assets.length,
          totalBytesEstimate: assets.reduce((s, a) => s + a.sizeBytes, 0),
          fileIds: assets.map((a) => a.fileId),
        });
      }
    }

    const uniqueTracks = [...uniqueById.values()];
    const out: BatchOfflineManifestResponse = {
      protocolVersion: MUSIC_PROTOCOL_VERSION,
      profile,
      format: format ?? null,
      bundles,
      missingBundles,
      uniqueTracks,
      totalUniqueTracks: uniqueTracks.length,
      totalUniqueBytesEstimate: uniqueTracks.reduce((s, t) => s + t.sizeBytes, 0),
    };
    return out;
  });

  // ---------- 5. Apple CarPlay & Android Auto Browse Tree & Voice Search ----------
  app.get<{ Querystring: { parentId?: string; limit?: string } }>('/api/music/automotive/tree', {
    schema: { querystring: AUTOMOTIVE_TREE_QUERY_SCHEMA },
  }, async (req, reply) => {
    const parentId = req.query.parentId?.trim() || 'root';
    const limit = Math.max(1, Math.min(100, Number(req.query.limit || 40)));
    const ownerKey = req.user?.id ?? 'local';
    const isAdmin = !req.user || can(req.user, 'admin');
    const streamable = streamableAudioSql('f');

    if (parentId === 'root') {
      const [likedCnt, plCnt, albumCnt, radioCnt] = await Promise.all([
        db.query<{ n: number }>(`select count(*)::int as n from music_like where owner_key = $1 and kind = 'track' and file_id is not null`, [ownerKey]),
        db.query<{ n: number }>(
          !isAdmin && req.user
            ? `select count(*)::int as n from music_playlist p where p.is_shared = true or p.owner_id = $1 or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1)`
            : `select count(*)::int as n from music_playlist`,
          !isAdmin && req.user ? [req.user.id] : [],
        ),
        db.query<{ n: number }>(`select count(*)::int as n from work where kind = 'album' and added_at is not null and status = 'active'`),
        db.query<{ n: number }>(`select count(*)::int as n from music_radio_station where user_id = $1 or user_id = 'local'`, [ownerKey]),
      ]);

      const nodes: AutomotiveBrowseNode[] = [
        { id: 'tab:home', kind: 'tab', title: 'Home', subtitle: 'Recently added & picks', artworkUrl: null, playable: false, browsable: true },
        {
          id: 'tab:daily-mixes',
          kind: 'folder',
          title: 'Daily Mixes',
          subtitle: 'Personalized auto-mixes',
          artworkUrl: null,
          playable: false,
          browsable: true,
          badge: 'Mix',
        },
        {
          id: 'tab:liked',
          kind: 'playlist',
          title: 'Liked Songs',
          subtitle: `${likedCnt.rows[0]?.n ?? 0} songs`,
          artworkUrl: null,
          playable: true,
          browsable: true,
          trackCount: likedCnt.rows[0]?.n ?? 0,
          badge: 'Liked',
        },
        {
          id: 'tab:playlists',
          kind: 'folder',
          title: 'Playlists',
          subtitle: `${plCnt.rows[0]?.n ?? 0} playlists`,
          artworkUrl: null,
          playable: false,
          browsable: true,
          trackCount: plCnt.rows[0]?.n ?? 0,
        },
        {
          id: 'tab:albums',
          kind: 'folder',
          title: 'Albums',
          subtitle: `${albumCnt.rows[0]?.n ?? 0} albums`,
          artworkUrl: null,
          playable: false,
          browsable: true,
          trackCount: albumCnt.rows[0]?.n ?? 0,
        },
        {
          id: 'tab:radio',
          kind: 'folder',
          title: 'Live Radio',
          subtitle: `${radioCnt.rows[0]?.n ?? 0} stations`,
          artworkUrl: null,
          playable: false,
          browsable: true,
          trackCount: radioCnt.rows[0]?.n ?? 0,
          badge: 'LIVE',
        },
      ];
      const out: AutomotiveTreeResponse = { protocolVersion: MUSIC_PROTOCOL_VERSION, parentId: 'root', title: 'Muse Music', nodes };
      return out;
    }

    if (parentId === 'tab:daily-mixes') {
      const mixes = await buildDailyMixes(db, req.user?.id ?? null);
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Daily Mixes',
        nodes: mixes.slice(0, limit).map((m): AutomotiveBrowseNode => ({
          id: `daily-mix:${m.id}`,
          kind: 'playlist',
          title: m.title,
          subtitle: m.subtitle,
          artworkUrl: m.covers[0] ?? null,
          playable: m.tracks.length > 0,
          browsable: true,
          trackCount: m.tracks.length,
          badge: 'Mix',
        })),
      };
    }

    if (parentId.startsWith('daily-mix:')) {
      const mixId = parentId.slice('daily-mix:'.length);
      const mixes = await buildDailyMixes(db, req.user?.id ?? null);
      const mix = mixes.find((m) => m.id === mixId);
      if (!mix) return reply.code(404).send({ error: 'Daily mix not found' });
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: mix.title,
        nodes: mix.tracks.slice(0, limit).map((t): AutomotiveBrowseNode => ({
          id: `track:${t.fileId}`,
          kind: 'track',
          title: t.title,
          subtitle: t.artist,
          artworkUrl: t.coverUrl,
          playable: true,
          browsable: false,
          fileId: t.fileId,
          streamUrl: `/api/music/stream/${t.fileId}`,
          durationMs: t.durationMs,
        })),
      };
    }

    if (parentId === 'tab:home') {
      const { rows } = await db.query<{ id: string; title: string; artist_name: string; cover_url: string | null; mbid: string | null }>(
        `select w.id, w.title, coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where w.kind = 'album' and w.added_at is not null and w.status = 'active'
          order by w.added_at desc
          limit $1`,
        [limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Home',
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `album:${r.id}`,
          kind: 'album',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.mbid),
          playable: true,
          browsable: true,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId === 'tab:liked') {
      const { rows } = await db.query<{
        file_id: string;
        title: string;
        artist_name: string;
        cover_url: string | null;
        album_mbid: string | null;
        duration_ms: number | null;
      }>(
        `select f.id as file_id, coalesce(ml.title, u.title, w.title) as title,
                coalesce(ml.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                coalesce(ml.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                ml.album_mbid, ml.duration_ms
           from music_like ml
           join file f on f.id = ml.file_id
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
          where ml.owner_key = $1 and ml.kind = 'track' and ml.file_id is not null
            and w.added_at is not null and w.status = 'active' and ${streamable}
          order by ml.created_at desc
          limit $2`,
        [ownerKey, limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Liked Songs',
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `track:${r.file_id}`,
          kind: 'track',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.album_mbid),
          playable: true,
          browsable: false,
          fileId: r.file_id,
          streamUrl: `/api/music/stream/${r.file_id}`,
          durationMs: r.duration_ms,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId === 'tab:playlists') {
      const { rows } = await db.query<{ id: string; title: string; cover_url: string | null; pinned: boolean; track_count: number }>(
        !isAdmin && req.user
          ? `select p.id, p.title, p.cover_url, p.pinned,
                    (select count(*)::int from music_playlist_track t where t.playlist_id = p.id and t.file_id is not null) as track_count
               from music_playlist p
              where p.is_shared = true or p.owner_id = $1 or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $1)
              order by p.pinned desc, p.updated_at desc
              limit $2`
          : `select p.id, p.title, p.cover_url, p.pinned,
                    (select count(*)::int from music_playlist_track t where t.playlist_id = p.id and t.file_id is not null) as track_count
               from music_playlist p
              order by p.pinned desc, p.updated_at desc
              limit $1`,
        !isAdmin && req.user ? [req.user.id, limit] : [limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Playlists',
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `playlist:${r.id}`,
          kind: 'playlist',
          title: r.title,
          subtitle: `${r.track_count} ${r.track_count === 1 ? 'song' : 'songs'}`,
          artworkUrl: r.cover_url,
          playable: true,
          browsable: true,
          trackCount: r.track_count,
          badge: r.pinned ? 'Pinned' : null,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId.startsWith('playlist:')) {
      const pid = parentId.slice('playlist:'.length);
      if (!/^[0-9a-f-]{36}$/i.test(pid)) return reply.code(400).send({ error: 'Invalid playlist parentId' });
      const { rows: [pl] } = await db.query<{ id: string; title: string; owner_id: string | null; is_shared: boolean }>(
        `select id, title, owner_id, is_shared from music_playlist where id = $1`,
        [pid],
      );
      if (!pl) return reply.code(404).send({ error: 'Playlist not found' });
      if (!isAdmin && req.user && !pl.is_shared && pl.owner_id !== req.user.id) {
        const { rows: [mem] } = await db.query(`select 1 from music_playlist_member where playlist_id = $1 and user_id = $2`, [pl.id, req.user.id]);
        if (!mem) return reply.code(403).send({ error: 'Not allowed to access this playlist' });
      }
      const { rows } = await db.query<{
        file_id: string;
        title: string;
        artist_name: string;
        cover_url: string | null;
        album_mbid: string | null;
        duration_ms: number | null;
      }>(
        `select f.id as file_id, coalesce(t.title, u.title, w.title) as title,
                coalesce(t.artist_name, w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                coalesce(t.cover_url, nullif(w.metadata->>'poster_path', '')) as cover_url,
                t.album_mbid, t.duration_ms
           from music_playlist_track t
           join file f on f.id = t.file_id
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
          where t.playlist_id = $1 and t.file_id is not null and w.status = 'active' and ${streamable}
          order by t.position asc, t.added_at asc
          limit $2`,
        [pl.id, limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: pl.title,
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `track:${r.file_id}`,
          kind: 'track',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.album_mbid),
          playable: true,
          browsable: false,
          fileId: r.file_id,
          streamUrl: `/api/music/stream/${r.file_id}`,
          durationMs: r.duration_ms,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId === 'tab:albums') {
      const { rows } = await db.query<{ id: string; title: string; artist_name: string; cover_url: string | null; mbid: string | null; track_count: number }>(
        `select w.id, w.title, coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid,
                (select count(*)::int from file f where f.work_id = w.id and ${streamable}) as track_count
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where w.kind = 'album' and w.added_at is not null and w.status = 'active'
          order by w.title asc
          limit $1`,
        [limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Albums',
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `album:${r.id}`,
          kind: 'album',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.mbid),
          playable: true,
          browsable: true,
          trackCount: r.track_count,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId.startsWith('album:')) {
      const wid = parentId.slice('album:'.length);
      if (!/^[0-9a-f-]{36}$/i.test(wid)) return reply.code(400).send({ error: 'Invalid album parentId' });
      const { rows: [album] } = await db.query<{ id: string; title: string; artist_name: string; cover_url: string | null; mbid: string | null }>(
        `select w.id, w.title, coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where w.id = $1 and w.kind = 'album' and w.added_at is not null and w.status = 'active'`,
        [wid],
      );
      if (!album) return reply.code(404).send({ error: 'Album not found' });
      const cover = resolveCover(album.cover_url, album.mbid);
      const { rows } = await db.query<{ file_id: string; title: string; duration_ms: number | null }>(
        `select f.id as file_id,
                coalesce(u.title, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
                (u.metadata->>'lengthMs')::int as duration_ms
           from file f left join unit u on u.id = f.unit_ids[1]
          where f.work_id = $1 and ${streamable}
          order by
            coalesce(case when jsonb_typeof(u.numbering->'disc') = 'number' then (u.numbering->>'disc')::int end, 1) asc,
            coalesce(case when jsonb_typeof(u.numbering->'track') = 'number' then (u.numbering->>'track')::int end, 9999) asc,
            f.path asc
          limit $2`,
        [album.id, limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: album.title,
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `track:${r.file_id}`,
          kind: 'track',
          title: r.title,
          subtitle: album.artist_name,
          artworkUrl: cover,
          playable: true,
          browsable: false,
          fileId: r.file_id,
          streamUrl: `/api/music/stream/${r.file_id}`,
          durationMs: r.duration_ms,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId.startsWith('artist:')) {
      const aid = parentId.slice('artist:'.length);
      if (!/^[0-9a-f-]{36}$/i.test(aid)) return reply.code(400).send({ error: 'Invalid artist parentId' });
      const { rows: [artist] } = await db.query<{ id: string; title: string; mbid: string | null }>(
        `select w.id, w.title, e.value as mbid
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'artist' and status = 'current' limit 1
           ) e on true
          where w.id = $1 and w.kind = 'artist' and w.added_at is not null and w.status = 'active'`,
        [aid],
      );
      if (!artist) return reply.code(404).send({ error: 'Artist not found' });
      const { rows } = await db.query<{ id: string; title: string; cover_url: string | null; mbid: string | null; year: number | null }>(
        `select a.id, a.title, nullif(a.metadata->>'poster_path', '') as cover_url, e.value as mbid, a.year
           from work a
           left join lateral (
             select value from external_id where work_id = a.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where a.kind = 'album' and a.added_at is not null and a.status = 'active'
            and (lower(coalesce(a.metadata->>'artistName', '')) = lower($1)
                 or ($2::text is not null and a.metadata->>'artistMbid' = $2::text))
          order by a.year desc nulls last, a.title asc
          limit $3`,
        [artist.title, artist.mbid, limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: artist.title,
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `album:${r.id}`,
          kind: 'album',
          title: r.title,
          subtitle: r.year ? `${artist.title} · ${r.year}` : artist.title,
          artworkUrl: resolveCover(r.cover_url, r.mbid),
          playable: true,
          browsable: true,
        })),
      } satisfies AutomotiveTreeResponse;
    }

    if (parentId === 'tab:radio') {
      const { rows } = await db.query<{
        id: string;
        name: string;
        stream_url: string;
        favicon: string | null;
        country: string | null;
        codec: string | null;
        bitrate: number | null;
      }>(
        `select id, name, stream_url, favicon, country, codec, bitrate
           from music_radio_station
          where user_id = $1 or user_id = 'local'
          order by created_at desc
          limit $2`,
        [ownerKey, limit],
      );
      return {
        protocolVersion: MUSIC_PROTOCOL_VERSION,
        parentId,
        title: 'Live Radio',
        nodes: rows.map((r): AutomotiveBrowseNode => ({
          id: `radio:${r.id}`,
          kind: 'radio',
          title: r.name,
          subtitle: [r.country, r.codec && r.bitrate ? `${r.codec} ${r.bitrate}k` : r.codec].filter(Boolean).join(' · ') || 'Live Radio',
          artworkUrl: r.favicon,
          playable: true,
          browsable: false,
          streamUrl: r.stream_url,
          badge: 'LIVE',
        })),
      } satisfies AutomotiveTreeResponse;
    }

    return reply.code(404).send({ error: `Unknown automotive browse parentId: ${parentId}` });
  });

  app.get<{ Querystring: { q: string; kind?: string; limit?: string } }>('/api/music/automotive/search', {
    schema: { querystring: AUTOMOTIVE_SEARCH_QUERY_SCHEMA },
  }, async (req) => {
    const q = req.query.q.trim();
    const kind = req.query.kind ?? 'all';
    const limit = Math.max(1, Math.min(30, Number(req.query.limit || 20)));
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const ownerKey = req.user?.id ?? 'local';
    const streamable = streamableAudioSql('f');
    const nodes: AutomotiveBrowseNode[] = [];

    if (kind === 'all' || kind === 'track') {
      const { rows } = await db.query<{
        file_id: string;
        title: string;
        artist_name: string;
        cover_url: string | null;
        album_mbid: string | null;
        duration_ms: number | null;
      }>(
        `select f.id as file_id,
                coalesce(u.title, regexp_replace(regexp_replace(f.path, '^.*/', ''), '\\.[^.]+$', '')) as title,
                coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                nullif(w.metadata->>'poster_path', '') as cover_url,
                e.value as album_mbid,
                coalesce((u.metadata->>'lengthMs')::int, (w.metadata->>'lengthMs')::int) as duration_ms
           from file f
           join work w on w.id = f.work_id
           left join unit u on u.id = f.unit_ids[1]
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where w.kind in ('album', 'track') and w.added_at is not null and w.status = 'active' and ${streamable}
            and (coalesce(u.title, f.path) ilike $1 escape '\\' or w.title ilike $1 escape '\\' or coalesce(w.metadata->>'artistName', '') ilike $1 escape '\\')
          order by w.added_at desc
          limit $2`,
        [like, limit],
      );
      for (const r of rows) {
        nodes.push({
          id: `track:${r.file_id}`,
          kind: 'track',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.album_mbid),
          playable: true,
          browsable: false,
          fileId: r.file_id,
          streamUrl: `/api/music/stream/${r.file_id}`,
          durationMs: r.duration_ms,
        });
      }
    }

    if ((kind === 'all' || kind === 'album') && nodes.length < limit) {
      const { rows } = await db.query<{ id: string; title: string; artist_name: string; cover_url: string | null; mbid: string | null }>(
        `select w.id, w.title, coalesce(w.metadata->>'artistName', 'Unknown Artist') as artist_name,
                nullif(w.metadata->>'poster_path', '') as cover_url, e.value as mbid
           from work w
           left join lateral (
             select value from external_id where work_id = w.id and provider = 'musicbrainz' and namespace = 'release_group' and status = 'current' limit 1
           ) e on true
          where w.kind = 'album' and w.added_at is not null and w.status = 'active'
            and (w.title ilike $1 escape '\\' or coalesce(w.metadata->>'artistName', '') ilike $1 escape '\\')
          limit $2`,
        [like, limit - nodes.length],
      );
      for (const r of rows) {
        nodes.push({
          id: `album:${r.id}`,
          kind: 'album',
          title: r.title,
          subtitle: r.artist_name,
          artworkUrl: resolveCover(r.cover_url, r.mbid),
          playable: true,
          browsable: true,
        });
      }
    }

    if ((kind === 'all' || kind === 'artist') && nodes.length < limit) {
      const { rows } = await db.query<{ id: string; title: string; cover_url: string | null }>(
        `select w.id, w.title, nullif(w.metadata->>'poster_path', '') as cover_url
           from work w
          where w.kind = 'artist' and w.added_at is not null and w.status = 'active'
            and w.title ilike $1 escape '\\'
          limit $2`,
        [like, limit - nodes.length],
      );
      for (const r of rows) {
        nodes.push({
          id: `artist:${r.id}`,
          kind: 'artist',
          title: r.title,
          subtitle: 'Artist',
          artworkUrl: r.cover_url,
          playable: false,
          browsable: true,
        });
      }
    }

    if ((kind === 'all' || kind === 'playlist') && nodes.length < limit) {
      const isAdmin = !req.user || can(req.user, 'admin');
      const { rows } = await db.query<{ id: string; title: string; cover_url: string | null }>(
        !isAdmin && req.user
          ? `select p.id, p.title, p.cover_url from music_playlist p
              where p.title ilike $1 escape '\\'
                and (p.is_shared = true or p.owner_id = $2 or exists (select 1 from music_playlist_member m where m.playlist_id = p.id and m.user_id = $2))
              limit $3`
          : `select p.id, p.title, p.cover_url from music_playlist p
              where p.title ilike $1 escape '\\'
              limit $2`,
        !isAdmin && req.user ? [like, req.user.id, limit - nodes.length] : [like, limit - nodes.length],
      );
      for (const r of rows) {
        nodes.push({
          id: `playlist:${r.id}`,
          kind: 'playlist',
          title: r.title,
          subtitle: 'Playlist',
          artworkUrl: r.cover_url,
          playable: true,
          browsable: true,
        });
      }
    }

    if ((kind === 'all' || kind === 'radio') && nodes.length < limit) {
      const { rows } = await db.query<{ id: string; name: string; stream_url: string; favicon: string | null; country: string | null }>(
        `select id, name, stream_url, favicon, country
           from music_radio_station
          where (user_id = $1 or user_id = 'local') and name ilike $2 escape '\\'
          limit $3`,
        [ownerKey, like, limit - nodes.length],
      );
      for (const r of rows) {
        nodes.push({
          id: `radio:${r.id}`,
          kind: 'radio',
          title: r.name,
          subtitle: r.country ?? 'Live Radio',
          artworkUrl: r.favicon,
          playable: true,
          browsable: false,
          streamUrl: r.stream_url,
          badge: 'LIVE',
        });
      }
    }

    return { protocolVersion: MUSIC_PROTOCOL_VERSION, query: q, nodes } satisfies AutomotiveSearchResponse;
  });
}
