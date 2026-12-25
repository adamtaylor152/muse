// What a person may do when they play something. One policy per person, set by an admin; every music stream route asks here.
//   - policyOf(user): the rules that apply to this person now (a managed profile never has more than its account)
//   - playbackRefusal(req, user): why this request may not play, in words for the viewer, or undefined
// The auth guard (auth.ts) runs playbackRefusal on every route in PLAY_ROUTES, so a play route cannot forget it.
import { BlockList, isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { User } from './auth.ts';

export type PlaybackPolicy = {
  /** May play music from this server at all. */
  play: boolean;
  /** May play from outside the home network. */
  remote: boolean;
  /** May have a song converted (transcoded) when their device cannot play it as it is. */
  transcode: boolean;
  /** May download for offline use. */
  download: boolean;
  /** Hours playback is allowed in: one list per rule holder (the person, and for a managed profile its account). Now must be inside a window of each. */
  schedules: Window[][];
};
/** Allowed hours on some days of the week (0 = Sunday), in the server's time zone: from "HH:MM" up to, not including, "HH:MM" ("24:00" = end of day). */
export type Window = { days: number[]; from: string; to: string };
export type StoredPolicy = Partial<Omit<PlaybackPolicy, 'schedules'>> & { schedule?: Window[] };

/** The request schema only says "an object": cleanPolicy checks it, so nothing is coerced or dropped on the way in. */
export const policySchema = { type: 'object' } as const;

const FLAGS = ['play', 'remote', 'transcode', 'download'];

/**
 * Checks playback rules sent by an admin. Returns them (null = remove that rule), or the reason they were refused.
 * Strict on purpose: an unknown key or a wrong type is an error, never dropped or converted, so a rule an admin
 * thinks they set is a rule that is stored.
 */
export function cleanPolicy(input: unknown): Record<string, boolean | Window[] | null> | string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'playback must be an object';
  const out: Record<string, boolean | Window[] | null> = {};
  for (const [k, v] of Object.entries(input)) {
    if (k === 'schedule') {
      if (v !== null && !(Array.isArray(v) && v.length <= 14 && v.every(isWindow))) return SCHEDULE_SHAPE;
      // No hours at all is "any time", the same as no schedule: turning playback off is the `play` rule.
      out[k] = v?.length ? (v as Window[]).map((w) => ({ days: [...new Set(w.days)].sort(), from: w.from, to: w.to })) : null;
      continue;
    }
    if (FLAGS.includes(k)) {
      if (v !== null && typeof v !== 'boolean') return `playback.${k} must be true or false`;
    } else return `Unknown playback rule: ${k}`;
    out[k] = v;
  }
  return out;
}

const SCHEDULE_SHAPE = 'playback.schedule must be up to 14 entries like { "days": [1, 2, 3, 4, 5], "from": "07:00", "to": "20:00" } (days 0 to 6, 0 = Sunday; "to" at most "24:00" and not the same as "from"; a "to" before "from" runs past midnight into the next day), or null for any time';
const minutes = (t: unknown) => (typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(t) ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : NaN);
function isWindow(w: unknown): w is Window {
  if (!w || typeof w !== 'object' || Object.keys(w).some((k) => !['days', 'from', 'to'].includes(k))) return false;
  const { days, from, to } = w as Window;
  return Array.isArray(days) && days.length > 0 && days.length <= 7 && days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6) && minutes(from) < 1440 && Number.isFinite(minutes(to)) && minutes(from) !== minutes(to);
}
/** Is this moment inside one of the windows? Uses the server's time zone (set TZ where Muse runs). */
export const inSchedule = (schedule: Window[], now: Date) => {
  const m = now.getHours() * 60 + now.getMinutes();
  const day = now.getDay();
  return schedule.some((w) => {
    const [from, to] = [minutes(w.from), minutes(w.to)];
    if (from < to) return w.days.includes(day) && m >= from && m < to;
    // Past midnight ("21:00" to "07:00"): the hours belong to the day they start on, and run into the next morning.
    return (w.days.includes(day) && m >= from) || (w.days.includes((day + 6) % 7) && m < to);
  });
};

export const HOURS_OVER = 'You can’t play anything at this time of day. Your account has set hours for watching and listening.';
/** Is this person inside the hours set for them (their own and their account's)? No hours set is any time. */
export const withinHours = (user: Holder | undefined | null, now = new Date()) => policyOf(user).schedules.every((s) => inSchedule(s, now));

const OPEN: PlaybackPolicy = { play: true, remote: true, transcode: true, download: true, schedules: [] };

type Holder = Pick<User, 'roles' | 'playback' | 'accountPlayback'>;

/** The rules for this person. No user (setup mode) and admins: everything. A managed profile gets the stricter of its own and its account's. */
export function policyOf(user: Holder | undefined | null): PlaybackPolicy {
  if (!user || user.roles.includes('admin')) return OPEN;
  const own = user.playback ?? {};
  const acct = user.accountPlayback ?? {};
  const flag = (k: 'play' | 'remote' | 'transcode' | 'download') => own[k] !== false && acct[k] !== false;
  return {
    play: flag('play'), remote: flag('remote'), transcode: flag('transcode'), download: flag('download'),
    schedules: [own.schedule, acct.schedule].filter((s): s is Window[] => !!s?.length),
  };
}

// Home is this machine and private networks. Carrier and overlay ranges (100.64.0.0/10: CGNAT, Tailscale) are not home.
const HOME = new BlockList();
for (const [net, bits] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16]] as const) HOME.addSubnet(net, bits);
HOME.addAddress('::1', 'ipv6');
HOME.addSubnet('fc00::', 7, 'ipv6');
HOME.addSubnet('fe80::', 10, 'ipv6');
// Tailscale's IPv6 range sits inside the private one, and like its IPv4 range it is somewhere else, not home.
const OVERLAY = new BlockList();
OVERLAY.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
OVERLAY.addSubnet('100.64.0.0', 10);
const inList = (list: BlockList, ip: string) => {
  const a = ip.trim().replace(/^::ffff:/i, '');
  const family = isIP(a);
  if (list === HOME && family === 6 && OVERLAY.check(a, 'ipv6')) return false;
  return family !== 0 && list.check(a, family === 4 ? 'ipv4' : 'ipv6');
};

let proxies: { from: string; list: BlockList | null } = { from: '', list: null };
/** Reverse proxies Muse sits behind, from MUSE_TRUSTED_PROXIES: addresses or CIDR ranges, comma-separated. */
function trustedProxies(): BlockList | null {
  const from = process.env.MUSE_TRUSTED_PROXIES ?? '';
  if (from === proxies.from) return proxies.list;
  const list = new BlockList();
  let any = false;
  for (const entry of from.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, bits] = entry.split('/') as [string, string | undefined];
    const family = isIP(addr);
    if (!family) continue;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
    any = true;
  }
  proxies = { from, list: any ? list : null };
  return proxies.list;
}

const FORWARDING_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'];

/**
 * Is this request from outside the home network? When unsure, yes: a rule that says "at home only" must not be
 * talked out of it by a header anyone can send.
 *   - The connection comes from a public address: away.
 *   - It comes from a private address with no forwarding header: at home (a direct connection on the home network).
 *   - It was forwarded: at home only if it came from a proxy named in MUSE_TRUSTED_PROXIES, and the last address in
 *     X-Forwarded-For that is not one of those proxies is private. The proxy must set that header itself.
 * Not detectable here: a NAT that hides the viewer's address with no header (Docker Desktop's port forwarding, say)
 * makes everyone look at home; name it in MUSE_TRUSTED_PROXIES and it counts as a proxy that said nothing: away.
 */
export function isRemote(req: FastifyRequest): boolean {
  const peer = req.ip ?? '';
  if (!inList(HOME, peer)) return true;
  const trusted = trustedProxies();
  if (!trusted || !inList(trusted, peer)) return FORWARDING_HEADERS.some((h) => req.headers[h] !== undefined);
  const chain = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (let n = chain.length - 1; n >= 0; n--) {
    if (!inList(trusted, chain[n]!)) return !inList(HOME, chain[n]!);
  }
  return true;
}

/**
 * Did this request cross the internet unencrypted? True for plain HTTP straight from a public address (a port opened
 * on the router), and for a named proxy that says the viewer reached it over plain HTTP from outside. A proxy that
 * says nothing about the scheme is given the benefit of the doubt: most end TLS themselves.
 */
export function plainFromOutside(req: FastifyRequest): boolean {
  const peer = req.ip ?? '';
  const trusted = trustedProxies();
  // A named proxy first: what it says about the viewer's connection counts, not how the proxy reached Muse.
  if (trusted && inList(trusted, peer)) {
    // The last value is the one the named proxy wrote; earlier ones came with the request.
    return String(req.headers['x-forwarded-proto'] ?? '').split(',').at(-1)!.trim().toLowerCase() === 'http' && isRemote(req);
  }
  if (req.protocol === 'https') return false;
  // A private network such as Tailscale is somewhere else, but what crosses it is encrypted.
  return !inList(HOME, peer) && !inList(OVERLAY, peer);
}

/**
 * The address a request really came from, for limits counted per address and for what the owner is shown. The
 * connection's own address, unless that is a reverse proxy the owner named in MUSE_TRUSTED_PROXIES: then the last
 * address in X-Forwarded-For that is not one of those proxies (the proxy must set that header itself), or, with
 * MUSE_TRUST_CLOUDFLARE=1, Cloudflare's CF-Connecting-IP. A forwarding header from anyone else is not believed:
 * anyone can send one, and so choose whose count their wrong tries go on.
 */
let warned = false;
export function clientAddress(req: Pick<FastifyRequest, 'ip' | 'headers'>): string {
  const peer = (req.ip ?? '').trim();
  const trusted = trustedProxies();
  const xff = String(req.headers['x-forwarded-for'] ?? '');
  if (!trusted || !inList(trusted, peer)) {
    // Said once: behind a proxy nobody named, everyone shares the proxy's address and so one count of wrong tries.
    if (!warned && xff && inList(HOME, peer)) {
      warned = true;
      console.warn('[muse] A request came through a reverse proxy that is not named in MUSE_TRUSTED_PROXIES. Sign-in limits and the sign-in log use the proxy\'s address for everyone until it is named there.');
    }
    return peer || 'unknown';
  }
  const cf = req.headers['cf-connecting-ip'];
  if (process.env.MUSE_TRUST_CLOUDFLARE === '1' && typeof cf === 'string' && isIP(cf.trim())) return cf.trim();
  // From the right, the first hop that is not a named proxy is who asked. One that is not an address (a port added,
  // "unknown") ends the walk at the proxy: anything further left is whatever the caller typed.
  for (const hop of xff.split(',').map((h) => h.trim()).filter(Boolean).reverse()) {
    if (isIP(hop.replace(/^::ffff:/i, '')) === 0) break;
    if (!inList(trusted, hop)) return hop;
  }
  return peer || 'unknown';
}

/** Route templates that play something, and those that download. The guard refuses them by policy before any handler runs. */
const PLAY_ROUTES = new Set([
  'GET /api/music/stream/:fileId',
  'GET /api/music/radio/proxy/:id', 'GET /api/music/radio/relay', // a radio station, passed on by Muse
  'POST /api/music/players/:id/announce', // a speaker or other hardware player; its command route and a Jam's check in the handler, so stop and pause always work
  'POST /api/smart-home/presets/:id/run', // starts music in a room
]);
const DOWNLOAD_ROUTES = new Set([
  'POST /api/music/offline/manifest/batch', 'GET /api/music/offline/manifest',
]);
export const policyKindOf = (method: string, route: string): 'play' | 'download' | null => {
  const key = `${method === 'HEAD' ? 'GET' : method} ${route}`;
  return PLAY_ROUTES.has(key) ? 'play' : DOWNLOAD_ROUTES.has(key) ? 'download' : null;
};

/**
 * Why this person may not play (or download) on this request, in words for them; undefined when they may.
 */
export function playbackRefusal(req: FastifyRequest, user: Holder | undefined | null, opts: { kind?: 'play' | 'download'; now?: Date } = {}): string | undefined {
  const p = policyOf(user);
  if (p === OPEN) return undefined;
  if (!p.play) return 'Playback is turned off for your account. Ask whoever runs this server.';
  if (!withinHours(user, opts.now)) return HOURS_OVER;
  if (opts.kind === 'download' && !p.download) return 'Downloads are turned off for your account.';
  if (!p.remote && isRemote(req)) return 'Your account can only play at home, on the same network as this server.';
  return undefined;
}

/**
 * Films and episodes playing on each connected Plex, Jellyfin and Emby server, by the account there, as last seen
 * (plays.ts keeps it, asking every half minute). One not heard from for three minutes is off or out of reach, and counts for nothing. Music is left out: the household's limit on streams (Settings → Stream rules) is about video.
 */
export const serverStreams = new Map<string, { at: number; accounts: string[] }>();

/** How many of those belong to one of these accounts (`plex_id`, `jellyfin_id`). `except`: a server counted another way. */
export const streamsOnServers = (accounts: string[], except?: string, now = Date.now()): number =>
  [...serverStreams].reduce((n, [server, playing]) => (server === except || now - playing.at > 3 * 60_000 ? n : n + playing.accounts.filter((a) => accounts.includes(a)).length), 0);

