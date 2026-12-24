import { MOBILE_URL_SCHEME, type MobilePairingPayload } from './types.ts';

function sanitizeHttpOrigin(raw: string | null | undefined): string | null {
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

/**
 * Builds the canonical deep-link URI encoded into Muse Web's "Pair Mobile App" QR code:
 * `musemusic://pair?code=<CODE>&lan=<LAN_URL>&public=<PUBLIC_URL>&name=<NAME>&serverId=<ID>&pin=<PIN>`
 */
// A SHA-256 in base64url: 43 characters.
const PIN = /^[A-Za-z0-9_-]{43}$/;

export function buildMobilePairingUri(payload: MobilePairingPayload): string {
  const code = payload.code.trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,32}$/.test(code)) {
    throw new Error('Invalid mobile pairing code format');
  }
  const lan = sanitizeHttpOrigin(payload.lanUrl);
  if (!lan) {
    throw new Error('A valid http(s) LAN URL is required for mobile pairing');
  }
  const pub = sanitizeHttpOrigin(payload.publicUrl);
  const qs = new URLSearchParams();
  qs.set('code', code);
  qs.set('lan', lan);
  if (pub && pub !== lan) qs.set('public', pub);
  if (payload.serverName?.trim()) qs.set('name', payload.serverName.trim().slice(0, 80));
  if (payload.serverId?.trim()) qs.set('serverId', payload.serverId.trim().slice(0, 80));
  if (payload.pin && PIN.test(payload.pin)) qs.set('pin', payload.pin);
  return `${MOBILE_URL_SCHEME}://pair?${qs.toString()}`;
}

/** Parses and validates a `musemusic://pair?...` QR code URI. Returns null if malformed. */
export function parseMobilePairingUri(uri: string): MobilePairingPayload | null {
  try {
    const u = new URL(uri.trim());
    if (u.protocol !== `${MOBILE_URL_SCHEME}:`) return null;
    const hostOrPath = (u.hostname || u.pathname.replace(/^\/+/, '')).toLowerCase();
    if (hostOrPath !== 'pair') return null;
    const code = (u.searchParams.get('code') ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{6,32}$/.test(code)) return null;
    const lanUrl = sanitizeHttpOrigin(u.searchParams.get('lan'));
    if (!lanUrl) return null;
    const publicUrl = sanitizeHttpOrigin(u.searchParams.get('public'));
    const serverName = u.searchParams.get('name')?.trim().slice(0, 80) || null;
    const serverId = u.searchParams.get('serverId')?.trim().slice(0, 80) || null;
    const pin = u.searchParams.get('pin');
    return { code, lanUrl, publicUrl, serverName, serverId, ...(pin && PIN.test(pin) ? { pin } : {}) };
  } catch {
    return null;
  }
}
