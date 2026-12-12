import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  clientIpForRateLimit,
  createRateLimiter,
  isAllowedInMusicOnlyMode,
  isPrivateOrLoopbackIp,
  isRemoteRequest,
  normalizeRemoteOrigin,
  parseTailscaleStatus,
} from '../src/music-remote.ts';

describe('music remote access helpers (Tier 1 & Tier 2)', () => {
  it('normalizes valid http/https origins and rejects credentials or invalid schemes', () => {
    assert.equal(normalizeRemoteOrigin('https://music.example.com///'), 'https://music.example.com');
    assert.equal(normalizeRemoteOrigin('https://muse.tail123.ts.net/muse/'), 'https://muse.tail123.ts.net/muse');
    assert.equal(normalizeRemoteOrigin('   '), '');
    assert.throws(() => normalizeRemoteOrigin('ftp://music.example.com'));
    assert.throws(() => normalizeRemoteOrigin('https://user:pass@music.example.com'));
    assert.throws(() => normalizeRemoteOrigin('not a url'));
  });

  it('classifies private/LAN/Tailnet IPs vs public internet IPs accurately', () => {
    assert.equal(isPrivateOrLoopbackIp('127.0.0.1'), true);
    assert.equal(isPrivateOrLoopbackIp('::1'), true);
    assert.equal(isPrivateOrLoopbackIp('::ffff:192.168.1.50'), true);
    assert.equal(isPrivateOrLoopbackIp('10.0.0.15'), true);
    assert.equal(isPrivateOrLoopbackIp('172.20.0.4'), true);
    assert.equal(isPrivateOrLoopbackIp('100.88.12.34'), true); // Tailscale CGNAT range
    assert.equal(isPrivateOrLoopbackIp('8.8.8.8'), false);
    assert.equal(isPrivateOrLoopbackIp('203.0.113.42'), false);
  });

  it('detects remote requests via Cloudflare headers, public Host match, or public IP while keeping LAN open', () => {
    assert.equal(
      isRemoteRequest({ headers: { host: '192.168.1.50:4000' }, ip: '192.168.1.25' }, 'music.example.com'),
      false,
    );
    assert.equal(
      isRemoteRequest({ headers: { host: 'music.example.com' }, ip: '127.0.0.1' }, 'music.example.com'),
      true,
    );
    assert.equal(
      isRemoteRequest({ headers: { 'cf-connecting-ip': '203.0.113.9', host: 'localhost:4000' }, ip: '127.0.0.1' }, null),
      true,
    );
    assert.equal(
      isRemoteRequest({ headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' }, ip: '10.0.0.1' }, null),
      true,
    );
  });

  it('enforces Music-Only Remote Mode allowlist strictly', () => {
    // Permitted remote music/mobile endpoints
    assert.equal(isAllowedInMusicOnlyMode('/api/health', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/img?u=abc', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/auth/mobile/login', 'POST'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/auth/mobile/refresh', 'POST'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/sync?limit=500', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/stream/file-123', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/lyrics?title=Test', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/rest/stream.view', 'GET'), true);

    // Blocked admin, download, Movies/TV, and remote-config mutation endpoints
    assert.equal(isAllowedInMusicOnlyMode('/api/settings/auth', 'PUT'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/users', 'POST'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/library/123', 'DELETE'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/downloads', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/system/aggregator', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/remote/config', 'PUT'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/remote/status', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/sonic/config', 'PUT'), false);
  });

  it('parses Tailscale status JSON cleanly', () => {
    const parsed = parseTailscaleStatus(
      JSON.stringify({
        BackendState: 'Running',
        Self: { DNSName: 'muse-nas.tail12345.ts.net.', TailscaleIPs: ['100.90.10.5', 'fd7a::1'] },
      }),
      4000,
    );
    assert.equal(parsed.installed, true);
    assert.equal(parsed.running, true);
    assert.equal(parsed.dnsName, 'muse-nas.tail12345.ts.net');
    assert.equal(parsed.httpsUrl, 'https://muse-nas.tail12345.ts.net');
    assert.equal(parsed.tailnetIp, '100.90.10.5');
    assert.equal(parsed.funnelCommand, 'tailscale funnel --bg 4000');
  });

  it('rate-limits excessive mobile auth attempts and prefers Cloudflare/proxy client IP', () => {
    const limiter = createRateLimiter({ maxAttempts: 3, windowMs: 60_000 });
    assert.equal(limiter.check('1.2.3.4', 1000).allowed, true);
    assert.equal(limiter.check('1.2.3.4', 2000).allowed, true);
    assert.equal(limiter.check('1.2.3.4', 3000).allowed, true);
    const blocked = limiter.check('1.2.3.4', 4000);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 55);
    assert.equal(limiter.check('1.2.3.4', 65_000).allowed, true);

    assert.equal(
      clientIpForRateLimit({ headers: { 'cf-connecting-ip': '203.0.113.5' }, ip: '127.0.0.1' }),
      '203.0.113.5',
    );
  });
});
