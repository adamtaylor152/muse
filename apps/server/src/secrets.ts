// Encrypting what MUSE stores for people (Plex tokens, and the keys and passwords in integration settings), so a database copy or backup alone doesn't give them away.
// The key lives outside the database: MUSE_SECRET_KEY, or a key file MUSE makes on first use.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix, win32 } from 'node:path';
import { configDir } from './paths.ts';

const PREFIX = 'v1:';
let key: Buffer | undefined;

/**
 * Resolves secret.key path. Explicit MUSE_CONFIG_DIR / MUSE_DATA_DIR overrides are always authoritative.
 * Otherwise, if a legacy `~/.config/muse/secret.key` exists and no key exists yet at the OS-standard
 * default path, reuse the legacy key so existing installs never lose decryption on upgrade.
 */
export const keyFile = (
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  exists: (p: string) => boolean = existsSync,
) => {
  const p = platform === 'win32' ? win32 : posix;
  const primary = p.join(configDir(env, platform, home), 'secret.key');
  const explicitOverride = Boolean((env.MUSE_CONFIG_DIR || env.MUSE_DATA_DIR) && env.MUSE_CONFIG_DIR_IMPLICIT !== '1');
  if (explicitOverride || exists(primary)) return primary;
  const legacy = p.join(home, '.config', 'muse', 'secret.key');
  if (legacy !== primary && exists(legacy)) return legacy;
  return primary;
};

function secretKey() {
  if (key) return key;
  const env = process.env.MUSE_SECRET_KEY;
  if (env) return (key = createHash('sha256').update(env).digest());
  const file = keyFile();
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString('base64'), { mode: 0o600, flag: 'wx' });
  }
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600); } catch { /* ignore on non-POSIX filesystems */ }
  }
  return (key = createHash('sha256').update(readFileSync(file, 'utf8').trim()).digest());
}

/** AES-256-GCM: `v1:` + base64(iv | tag | ciphertext). */
export function seal(text: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', secretKey(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

/** The plain text of a sealed value. Values from before encryption (no prefix) come back as they are. */
export function unseal(value: string) {
  if (!value.startsWith(PREFIX)) return value;
  const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
  const d = createDecipheriv('aes-256-gcm', secretKey(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

export const isSealed = (value: string) => value.startsWith(PREFIX);

// Keys and passwords inside integration settings (media servers, indexers, download clients, notification channels, settings).
export const SECRET_KEYS = /token|password|apikey|api_key|secret|private_?key|webhook_?url|user_?key|database_?url|^p256dh$|^auth$|^headers$|^urls$|^key$/i;
// Additional keys that are secrets inside integration/notification configs when redacting API responses.
export const REDACT_KEYS = SECRET_KEYS;
// URL fields that may embed credentials (userinfo or query secrets) and should be sealed when sensitive and redacted on read.
const SENSITIVE_URL_KEYS = /^(url|proxyUrl|flaresolverrUrl|brokerUrl)$/i;
const SENSITIVE_QUERY_PARAM = /^(apikey|api_key|token|password|secret|pass|key)$/i;
const URL_WITH_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Returns true if a URL string embeds userinfo credentials or sensitive query parameters (any scheme). */
export function hasUrlCredentials(raw: string): boolean {
  if (!URL_WITH_SCHEME_RE.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return true;
    for (const k of u.searchParams.keys()) {
      if (SENSITIVE_QUERY_PARAM.test(k)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Redacts embedded password/userinfo and sensitive query parameters from any URL string for safe API output. */
export function redactUrlCredentials(raw: string): string {
  if (!URL_WITH_SCHEME_RE.test(raw)) return raw;
  try {
    const u = new URL(raw);
    let changed = false;
    if (u.password) {
      u.password = '***';
      changed = true;
    } else if (u.username) {
      u.username = '***';
      changed = true;
    }
    for (const k of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_PARAM.test(k)) {
        u.searchParams.set(k, '***');
        changed = true;
      }
    }
    return changed ? u.toString() : raw;
  } catch {
    return raw;
  }
}

/** Strips any embedded `?apikey=` (case-insensitive) from a settings `url` and moves it into `settings.apiKey` when unset. */
export function normalizeSettingsUrlSecrets(settings: Record<string, unknown>): Record<string, unknown> {
  const rawUrl = typeof settings.url === 'string' ? settings.url.trim() : '';
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return settings;
  try {
    const u = new URL(rawUrl);
    let embeddedKey = '';
    const keysToDelete: string[] = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (k.toLowerCase() === 'apikey') {
        if (!embeddedKey && v.trim()) embeddedKey = v.trim();
        keysToDelete.push(k);
      }
    }
    if (!keysToDelete.length) return settings;
    for (const k of keysToDelete) u.searchParams.delete(k);
    const existingKey = typeof settings.apiKey === 'string' ? settings.apiKey.trim() : '';
    return {
      ...settings,
      url: u.toString(),
      ...(!existingKey && embeddedKey ? { apiKey: embeddedKey } : {}),
    };
  } catch {
    return settings;
  }
}

const walk = (v: unknown, f: (s: string, key?: string, under?: boolean) => string, under = false, key?: string): unknown =>
  typeof v === 'string' ? (under || (key && SENSITIVE_URL_KEYS.test(key)) ? f(v, key, under) : v)
  : Array.isArray(v) ? v.map((x) => walk(x, f, under))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, f, under || SECRET_KEYS.test(k), k)]))
  : v;

/** Seal every secret field (and any URL field carrying credentials) before saving. Already-sealed values stay as they are. */
export const sealFields = <T>(settings: T): T =>
  walk(settings, (s, k, under) => {
    if (!s || isSealed(s)) return s;
    if (!under && k && SENSITIVE_URL_KEYS.test(k) && !SECRET_KEYS.test(k)) {
      return hasUrlCredentials(s) ? seal(s) : s;
    }
    return seal(s);
  }) as T;
/** The reverse; run on every jsonb value read (app.ts), so code using settings sees plain values. */
export const openFields = (v: unknown) => walk(v, (s) => (isSealed(s) ? unseal(s) : s));

/** Seal every non-empty string value of a flat key-value record (e.g., `metadataKeys`). */
export function sealRecord<T extends Record<string, string | undefined>>(rec: T): T {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(rec)) out[k] = typeof v === 'string' && v && !isSealed(v) ? seal(v) : v;
  return out as T;
}

/** Unseal every sealed string value of a flat key-value record (e.g., `metadataKeys`). */
export function unsealRecord<T extends Record<string, string | undefined>>(rec: T | null | undefined): T {
  if (!rec) return {} as T;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(rec)) out[k] = typeof v === 'string' && isSealed(v) ? unseal(v) : v;
  return out as T;
}

/** Strips sensitive URL userinfo, query parameters, bearer/basic tokens, and JSON credential fields from error strings before logging or persisting. */
export function sanitizeErrorMessage(err: unknown, maxLen = 200): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::[^/\s@]+)?@/gi, '$1***:***@')
    .replace(/([?&](?:X-Plex-Token|api_key|apikey|token|secret|pin|password|key)=)[^&\s)'"]+/gi, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    // A response body can echo credentials back as JSON fields: "api_key":"…", "AccessToken": "…".
    .replace(/("[\w-]*(?:token|api_?key|secret|password|passwd|pin|credential)[\w-]*"\s*:\s*)(?:"(?:[^"\\]|\\.)*"?|[^\s,}\]]+)/gi, '$1"[redacted]"')
    .slice(0, maxLen);
}
