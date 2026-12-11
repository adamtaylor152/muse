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

// Keys and passwords inside integration settings (media servers, indexers, download clients, notification channels).
export const SECRET_KEYS = /token|password|apikey|api_key|secret/i;
const walk = (v: unknown, f: (s: string) => string, under = false): unknown =>
  typeof v === 'string' ? (under ? f(v) : v)
  : Array.isArray(v) ? v.map((x) => walk(x, f, under))
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, f, under || SECRET_KEYS.test(k))]))
  : v;

/** Seal every secret field (any depth) before saving settings. Already-sealed values stay as they are. */
export const sealFields = <T>(settings: T): T => walk(settings, (s) => (s && !isSealed(s) ? seal(s) : s)) as T;
/** The reverse; run on every jsonb value read (app.ts), so code using settings sees plain values. */
export const openFields = (v: unknown) => walk(v, (s) => (isSealed(s) ? unseal(s) : s));
