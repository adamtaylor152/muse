// Tier 1 & Tier 2 Self-Hosted Remote Access (Custom Reverse Proxy, Tailscale / Funnel, Cloudflare Tunnel),
// Music-Only Remote Security Guard, and Mobile Auth Rate Limiter.
// 100% direct self-hosted — Muse never proxies or relays user media through third-party Muse servers.
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { promisify } from 'node:util';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { can } from './auth.ts';
import { getSetting, setSetting } from './jobs.ts';

const execFileAsync = promisify(execFile);

export type RemoteAccessMode = 'none' | 'custom' | 'tailscale' | 'cloudflare';

export type RemoteAccessConfig = {
  mode: RemoteAccessMode;
  publicUrl: string;
  musicOnly: boolean;
  updatedAt?: string;
};

export type TailscaleStatus = {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  httpsUrl: string | null;
  tailnetIp: string | null;
  funnelCommand: string;
};

export type CloudflaredStatus = {
  installed: boolean;
  version: string | null;
  dockerComposeSnippet: string;
  cliCommand: string;
};

export type ExecRunner = (file: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: ExecRunner = async (file, args, timeoutMs) => {
  const { stdout, stderr } = await execFileAsync(file, args, { timeout: timeoutMs, windowsHide: true });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export function normalizeRemoteOrigin(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return '';
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Remote URL must be a valid http:// or https:// URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Remote URL must start with https:// or http://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Remote URL must not contain embedded credentials');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function isPrivateOrLoopbackIp(rawIp: string | undefined | null): boolean {
  if (!rawIp) return true;
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip === '::1' || ip === 'localhost') return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 169 && b === 254) return true; // link-local
    if (a === 100 && b! >= 64 && b! <= 127) return true; // CGNAT / Tailnet
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1' || ip === '::') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true;
    return false;
  }
  return false;
}

function stripPort(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : h;
  }
  const idx = h.lastIndexOf(':');
  return idx > 0 ? h.slice(0, idx) : h;
}

export function isRemoteRequest(
  req: Pick<FastifyRequest, 'headers' | 'ip'>,
  publicHost: string | null,
): boolean {
  // Cloudflare Tunnel / Cloudflare proxy headers always mark an external internet request
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray']) return true;

  const fwdHost = typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
    : undefined;
  const host = typeof req.headers.host === 'string' ? req.headers.host : undefined;
  const effectiveHost = fwdHost || host;

  if (publicHost && effectiveHost && stripPort(effectiveHost) === publicHost.toLowerCase()) {
    return true;
  }

  const xff = typeof req.headers['x-forwarded-for'] === 'string'
    ? req.headers['x-forwarded-for'].split(',')[0]?.trim()
    : undefined;
  if (xff && !isPrivateOrLoopbackIp(xff)) return true;

  return !isPrivateOrLoopbackIp(req.ip);
}

/**
 * Paths permitted over remote connections when Music-Only Remote Mode is enabled.
 * Note: Fastify's rewriteUrl converts `/api/v1/*` -> `/api/*` before `onRequest`.
 */
export function isAllowedInMusicOnlyMode(rawUrl: string, method: string): boolean {
  const path = rawUrl.split('?')[0]!;
  // Never block non-API static assets or OpenSubsonic (/rest/*)
  if (!path.startsWith('/api/')) return true;
  if (path === '/api/health' && method === 'GET') return true;
  if (path === '/api/img' && method === 'GET') return true;
  // Mobile auth & token rotation
  if (path.startsWith('/api/auth/mobile/')) return true;
  // Remote access & sidecar URL config stay LAN-only so remote clients cannot disable Music-Only Mode or point sidecars elsewhere
  if (path.startsWith('/api/music/remote/') || path === '/api/music/sonic/config') return false;
  // All other music playback, delta sync, lyrics, radio, intelligence, connect, jam & offline APIs
  if (path === '/api/music' || path.startsWith('/api/music/')) return true;
  return false;
}

export function parseTailscaleStatus(rawJson: string, serverPort = 4000): TailscaleStatus {
  const funnelCommand = `tailscale funnel --bg ${serverPort}`;
  try {
    const parsed = JSON.parse(rawJson) as {
      BackendState?: string;
      Self?: { DNSName?: string; TailscaleIPs?: string[] };
    };
    const running = parsed.BackendState === 'Running';
    const rawDns = parsed.Self?.DNSName?.trim().replace(/\.$/, '') || null;
    const tailnetIp = parsed.Self?.TailscaleIPs?.find((ip) => net.isIPv4(ip)) ?? parsed.Self?.TailscaleIPs?.[0] ?? null;
    const httpsUrl = rawDns ? `https://${rawDns}` : null;
    return { installed: true, running, dnsName: rawDns, httpsUrl, tailnetIp, funnelCommand };
  } catch {
    return { installed: true, running: false, dnsName: null, httpsUrl: null, tailnetIp: null, funnelCommand };
  }
}

export async function detectTailscale(exec: ExecRunner = defaultExec, serverPort = 4000): Promise<TailscaleStatus> {
  try {
    const { stdout } = await exec('tailscale', ['status', '--json'], 2500);
    return parseTailscaleStatus(stdout, serverPort);
  } catch {
    return {
      installed: false,
      running: false,
      dnsName: null,
      httpsUrl: null,
      tailnetIp: null,
      funnelCommand: `tailscale funnel --bg ${serverPort}`,
    };
  }
}

export async function detectCloudflared(exec: ExecRunner = defaultExec, serverPort = 4000): Promise<CloudflaredStatus> {
  const dockerComposeSnippet = `  cloudflared:
    image: cloudflare/cloudflared:latest
    restart: unless-stopped
    command: tunnel --no-autoupdate run --token \${CLOUDFLARE_TUNNEL_TOKEN}
    depends_on: [app]
    # In Cloudflare Zero Trust Dashboard -> Public Hostname -> Service: http://app:${serverPort}`;
  const cliCommand = `cloudflared tunnel run --token <YOUR_CLOUDFLARE_TUNNEL_TOKEN>`;
  try {
    const { stdout, stderr } = await exec('cloudflared', ['--version'], 2000);
    const ver = (stdout || stderr).trim().split('\n')[0] || null;
    return { installed: true, version: ver, dockerComposeSnippet, cliCommand };
  } catch {
    return { installed: false, version: null, dockerComposeSnippet, cliCommand };
  }
}

/** Sliding-window per-IP rate limiter for internet-exposed mobile auth endpoints. */
export function createRateLimiter({ maxAttempts = 15, windowMs = 10 * 60_000 }: { maxAttempts?: number; windowMs?: number } = {}) {
  const hits = new Map<string, number[]>();
  return {
    check(key: string, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
      const cutoff = now - windowMs;
      const arr = (hits.get(key) ?? []).filter((ts) => ts > cutoff);
      if (arr.length >= maxAttempts) {
        const oldest = arr[0] ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
        hits.set(key, arr);
        return { allowed: false, retryAfterSec };
      }
      arr.push(now);
      hits.set(key, arr);
      if (hits.size > 2000) {
        for (const [k, v] of hits) {
          if (v.every((ts) => ts <= cutoff)) hits.delete(k);
        }
      }
      return { allowed: true, retryAfterSec: 0 };
    },
    reset() {
      hits.clear();
    },
  };
}

export function clientIpForRateLimit(req: Pick<FastifyRequest, 'headers' | 'ip'>): string {
  const cfIp = typeof req.headers['cf-connecting-ip'] === 'string' ? req.headers['cf-connecting-ip'].trim() : '';
  if (cfIp) return cfIp;
  const xff = typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'].split(',')[0]?.trim() : '';
  if (xff) return xff;
  return req.ip || 'unknown';
}

export function musicRemoteRoutes(
  app: FastifyInstance,
  { db, fetch: fx, exec = defaultExec }: { db: pg.Pool; fetch?: typeof fetch; exec?: ExecRunner },
) {
  const f = fx ?? fetch;
  const serverPort = Number(process.env.PORT) || 4000;

  let guardCache: { musicOnly: boolean; publicHost: string | null; expiresAt: number } | null = null;
  const invalidateGuardCache = () => {
    guardCache = null;
  };

  async function loadGuardState(): Promise<{ musicOnly: boolean; publicHost: string | null }> {
    const now = Date.now();
    if (guardCache && now < guardCache.expiresAt) return guardCache;
    const [cfg, savedPublic] = await Promise.all([
      getSetting<Partial<RemoteAccessConfig>>(db, 'music.remote.config'),
      getSetting<string>(db, 'publicUrl'),
    ]);
    const rawUrl = cfg?.publicUrl || savedPublic || process.env.MUSE_PUBLIC_URL || '';
    let publicHost: string | null = null;
    if (rawUrl) {
      try {
        publicHost = new URL(rawUrl).hostname.toLowerCase();
      } catch {
        publicHost = null;
      }
    }
    const state = { musicOnly: Boolean(cfg?.musicOnly), publicHost };
    guardCache = { ...state, expiresAt: now + 5_000 };
    return state;
  }

  // Music-Only Remote Mode Security Guard
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const { musicOnly, publicHost } = await loadGuardState();
    if (!musicOnly) return;
    if (!isRemoteRequest(req, publicHost)) return;
    if (isAllowedInMusicOnlyMode(req.url, req.method)) return;
    return reply.code(403).send({
      error: 'Remote access is restricted to Music-Only Mode. Open Muse from your home LAN to manage server settings.',
    });
  });

  app.get('/api/music/remote/status', async (req, reply) => {
    if (req.user && !can(req.user, 'admin')) {
      return reply.code(403).send({ error: 'Only admins can view remote access configuration' });
    }
    const [cfg, savedPublic, tailscale, cloudflared] = await Promise.all([
      getSetting<Partial<RemoteAccessConfig>>(db, 'music.remote.config'),
      getSetting<string>(db, 'publicUrl'),
      detectTailscale(exec, serverPort),
      detectCloudflared(exec, serverPort),
    ]);
    const publicUrl = (cfg?.publicUrl ?? savedPublic ?? process.env.MUSE_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
    const inferredMode: RemoteAccessMode = cfg?.mode ?? (
      !publicUrl ? 'none' : publicUrl.includes('.ts.net') ? 'tailscale' : 'custom'
    );
    return {
      config: {
        mode: inferredMode,
        publicUrl,
        musicOnly: Boolean(cfg?.musicOnly),
        updatedAt: cfg?.updatedAt ?? null,
      },
      tailscale,
      cloudflared,
      serverPort,
    };
  });

  app.put<{ Body: { mode?: RemoteAccessMode; publicUrl?: string; musicOnly?: boolean } }>(
    '/api/music/remote/config',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { enum: ['none', 'custom', 'tailscale', 'cloudflare'] },
            publicUrl: { type: 'string', maxLength: 250 },
            musicOnly: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) {
        return reply.code(403).send({ error: 'Only admins can update remote access settings' });
      }
      const prev = (await getSetting<Partial<RemoteAccessConfig>>(db, 'music.remote.config')) ?? {};
      const prevPublic = (await getSetting<string>(db, 'publicUrl')) ?? '';

      let normalizedUrl = prev.publicUrl ?? prevPublic;
      if (req.body.publicUrl !== undefined) {
        try {
          normalizedUrl = normalizeRemoteOrigin(req.body.publicUrl);
        } catch (err) {
          return reply.code(400).send({ error: (err as Error).message });
        }
      }
      const nextMode: RemoteAccessMode = req.body.mode ?? (normalizedUrl ? (prev.mode && prev.mode !== 'none' ? prev.mode : 'custom') : 'none');
      const next: RemoteAccessConfig = {
        mode: nextMode === 'none' ? 'none' : nextMode,
        publicUrl: nextMode === 'none' ? '' : normalizedUrl,
        musicOnly: req.body.musicOnly ?? Boolean(prev.musicOnly),
        updatedAt: new Date().toISOString(),
      };

      await setSetting(db, 'music.remote.config', next);
      await setSetting(db, 'publicUrl', next.publicUrl);
      invalidateGuardCache();
      return { ok: true, config: next };
    },
  );

  app.post<{ Body: { url?: string } }>(
    '/api/music/remote/test',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: { url: { type: 'string', maxLength: 250 } },
        },
      },
    },
    async (req, reply) => {
      if (req.user && !can(req.user, 'admin')) {
        return reply.code(403).send({ error: 'Only admins can test remote reachability' });
      }
      const savedPublic = (await getSetting<string>(db, 'publicUrl')) ?? '';
      let target: string;
      try {
        target = normalizeRemoteOrigin(req.body?.url ?? savedPublic);
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message });
      }
      if (!target) return reply.code(400).send({ error: 'Enter a Remote URL to test first.' });

      const parsed = new URL(target);
      const isTailnetHost = parsed.hostname.endsWith('.ts.net');
      // SSRF guard: reject loopback and private RFC1918 targets unless probing a Tailscale MagicDNS host
      if (!isTailnetHost) {
        if (net.isIP(parsed.hostname) && isPrivateOrLoopbackIp(parsed.hostname)) {
          return reply.code(400).send({ error: 'Remote test requires a public hostname or Tailscale (*.ts.net) URL, not a private LAN IP.' });
        }
        try {
          const resolved = await lookup(parsed.hostname, { all: true });
          if (resolved.length === 0 || resolved.some((r) => isPrivateOrLoopbackIp(r.address))) {
            return reply.code(400).send({ error: 'That hostname resolves to a private LAN or loopback IP.' });
          }
        } catch {
          return { reachable: false, https: parsed.protocol === 'https:', verifiedSelf: false, latencyMs: 0, error: `DNS lookup failed for ${parsed.hostname}` };
        }
      }

      const ownServerId = await getSetting<string>(db, 'music.mobile.serverId');
      const started = Date.now();
      try {
        const res = await f(`${target}/api/v1/music/mobile/discovery`, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) {
          return { reachable: false, https: parsed.protocol === 'https:', verifiedSelf: false, latencyMs, error: `HTTP ${res.status} from remote endpoint` };
        }
        const data = (await res.json()) as { protocolVersion?: number; serverId?: string; serverName?: string; version?: string };
        const verifiedSelf = Boolean(ownServerId && data.serverId === ownServerId) || data.protocolVersion === 1;
        return {
          reachable: true,
          https: parsed.protocol === 'https:',
          verifiedSelf,
          latencyMs,
          serverName: data.serverName ?? null,
          version: data.version ?? null,
        };
      } catch (err) {
        return {
          reachable: false,
          https: parsed.protocol === 'https:',
          verifiedSelf: false,
          latencyMs: Date.now() - started,
          error: (err as Error).message || 'Connection timed out',
        };
      }
    },
  );
}
