// Turning a failed call to someone else's app into something a person can act on: what happened, the likely
// cause, and where to fix it. Alerts in Needs attention and the health audit use this in place of the raw error text.
// The server log keeps the original message.
import { sanitizeErrorMessage } from './secrets.ts';

type App = {
  name: string;
  /** Where its connection is set up in MUSE. */
  where: string;
  /** What to check when it rejects the sign-in. */
  auth: string;
  /** What has to be switched on in the app for MUSE to connect at all. */
  up?: string;
  /** What a 403 usually means for this app, when it isn't the credentials. */
  forbidden?: string;
  /** What a 404 usually means for this app. */
  notFound?: string;
};

const CLIENTS = 'Settings → Download clients';
const INDEXERS = 'Settings → Indexers';
const SERVERS = 'Settings → Plex and Jellyfin';

// Keyed by the `implementation` of a download client or indexer, the `kind` of a media server, or a service name.
const APPS: Record<string, App> = {
  qbittorrent: {
    name: 'qBittorrent', where: CLIENTS,
    auth: `Check the username and password in ${CLIENTS}; they are the Web UI ones from qBittorrent’s Tools → Options → Web UI.`,
    up: 'In qBittorrent, the Web UI has to be switched on under Tools → Options → Web UI (its usual port is 8080).',
    forbidden: 'qBittorrent blocks an address for a while after several failed sign-ins, and can refuse requests that arrive through a reverse proxy. Wait for the ban to end or restart qBittorrent, and if you use a proxy, turn off Host header validation under Tools → Options → Web UI.',
  },
  transmission: {
    name: 'Transmission', where: CLIENTS,
    auth: `Check the username and password in ${CLIENTS}; they are set in Transmission under Preferences → Remote.`,
    up: 'In Transmission, “Allow remote access” has to be on under Preferences → Remote (its usual port is 9091).',
    forbidden: 'Transmission only answers addresses on its allowed list. Add the address MUSE runs on under Preferences → Remote → “Only allow these IP addresses”, or turn that list off.',
    notFound: `The address usually ends in /transmission/rpc. Check the URL in ${CLIENTS}.`,
  },
  deluge: {
    name: 'Deluge', where: CLIENTS,
    auth: `Check the password in ${CLIENTS}; it is the Deluge web UI password (“deluge” until you change it), not the daemon’s.`,
    up: 'MUSE talks to Deluge’s web UI, which has to be running (its usual port is 8112) and connected to a daemon in its Connection Manager.',
  },
  rtorrent: {
    name: 'rTorrent', where: CLIENTS,
    auth: `Check the username and password in ${CLIENTS}; they belong to the web server in front of rTorrent.`,
    up: 'rTorrent is reached through a web server or ruTorrent, which has to be running and passing XML-RPC through.',
    notFound: `The address needs the XML-RPC path, usually /RPC2, or /plugins/httprpc/action.php with ruTorrent. Check the URL in ${CLIENTS}.`,
  },
  sabnzbd: {
    name: 'SABnzbd', where: CLIENTS,
    auth: `Check the API key in ${CLIENTS}; copy the full API key (not the NZB key) from SABnzbd’s Config → General.`,
    up: 'SABnzbd’s usual port is 8080. If it only listens on its own machine, change its host to 0.0.0.0 under Config → General.',
    forbidden: 'SABnzbd refuses host names it doesn’t know. Add the name you use to reach it under Config → Special → host_whitelist.',
  },
  nzbget: {
    name: 'NZBGet', where: CLIENTS,
    auth: `Check the username and password in ${CLIENTS}; use NZBGet’s ControlUsername and ControlPassword from Settings → Security.`,
    up: 'NZBGet’s usual port is 6789.',
  },
  slskd: {
    name: 'slskd', where: CLIENTS,
    auth: `Check the API key in ${CLIENTS}; it has to match one listed under web → authentication → api_keys in slskd’s configuration.`,
    up: 'slskd’s usual port is 5030.',
  },
  torznab: {
    name: 'The indexer', where: INDEXERS,
    auth: `Check the API key in ${INDEXERS}. For Jackett it is at the top right of the Jackett dashboard; for Prowlarr it is under Settings → General.`,
    notFound: `Check the URL in ${INDEXERS}; copy the Torznab feed link from Jackett or Prowlarr exactly.`,
  },
  newznab: {
    name: 'The indexer', where: INDEXERS,
    auth: `Check the API key in ${INDEXERS}; it is on your profile or API page on the indexer’s site. An expired membership is rejected the same way.`,
    notFound: `Check the URL in ${INDEXERS}; most indexers want just the site address, such as https://example.com.`,
  },
  jackett: {
    name: 'Jackett', where: INDEXERS,
    auth: `Check the API key in ${INDEXERS}; it is at the top right of the Jackett dashboard.`,
    up: 'Jackett’s usual port is 9117.',
    notFound: 'If Jackett has a base path set, include it in the URL.',
  },
  prowlarr: {
    name: 'Prowlarr', where: INDEXERS,
    auth: `Check the API key in ${INDEXERS}; it is in Prowlarr under Settings → General.`,
    up: 'Prowlarr’s usual port is 9696.',
    notFound: 'If Prowlarr has a URL base set, include it in the URL.',
  },
  plex: {
    name: 'Plex', where: SERVERS,
    auth: `The Plex sign-in MUSE holds has expired or been revoked. Sign in with Plex again in ${SERVERS}.`,
    up: 'Plex’s usual port is 32400.',
  },
  // A person's own Plex account, as opposed to the server connection.
  'plex-user': {
    name: 'Plex', where: 'Settings → Your account',
    auth: 'Their Plex sign-in has expired or been revoked. Signing in with Plex again fixes this.',
  },
  jellyfin: {
    name: 'Jellyfin', where: SERVERS,
    auth: `Check the API key in ${SERVERS}; make a new one in Jellyfin under Dashboard → API Keys if it was removed.`,
    up: 'Jellyfin’s usual port is 8096.',
  },
  emby: {
    name: 'Emby', where: SERVERS,
    auth: `Check the API key in ${SERVERS}; make a new one in Emby under Settings → API Keys if it was removed.`,
    up: 'Emby’s usual port is 8096.',
  },
  subsonic: {
    name: 'The music server', where: SERVERS,
    auth: `Check the username and password in ${SERVERS}.`,
    notFound: 'Check the address; it should be the server’s own, without /rest on the end.',
  },
  trakt: {
    name: 'Trakt', where: 'Settings → Your account',
    auth: 'The Trakt connection has expired or been revoked. Connect Trakt again in Settings → Your account.',
  },
};

const FALLBACK: App = { name: 'The service', where: 'Settings', auth: 'Check the sign-in details in Settings.' };

const TLS = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS|ERR_SSL|EPROTO/;
const sentence = (s: string) => (/[.!?…]$/.test(s) ? s : `${s}.`);

/** Error codes from the error and whatever caused it (Node's fetch puts the real reason on `cause`). */
function codesOf(err: unknown): string[] {
  const out: string[] = [];
  for (let e = err as { code?: unknown; cause?: unknown; name?: unknown } | undefined, i = 0; e && typeof e === 'object' && i < 4; e = e.cause as typeof e, i++) {
    if (typeof e.code === 'string') out.push(e.code);
    if (e.name === 'TimeoutError' || e.name === 'AbortError') out.push('ETIMEDOUT');
  }
  return out;
}

function hostOf(err: unknown, msg: string): string | undefined {
  const named = msg.match(/(?:Can't reach|Timed out waiting for) ([^\s]+)/)?.[1];
  if (named && named !== 'the') return named;
  const url = (err as { url?: unknown } | null)?.url ?? msg.match(/https?:\/\/[^\s"'<>]+/)?.[0];
  if (typeof url !== 'string') return undefined;
  try { return new URL(url).host; } catch { return undefined; }
}

/** Files and folders: imports fail on these far more often than on anything an app says. */
function explainFile(code: string, path: string | undefined): string | undefined {
  const at = path ? `“${path}”` : 'The folder';
  if (code === 'ENOSPC') return `The disk is full, so nothing more can be written${path ? ` to “${path}”` : ''}. Free some space, then try again.`;
  if (code === 'EACCES' || code === 'EPERM') return `MUSE isn’t allowed to read or write ${path ? `“${path}”` : 'that folder'}. Give the user MUSE runs as access to it; in Docker that user is set on the container.`;
  if (code === 'ENOENT') return `${at} isn’t there. It may have been moved or deleted, or the drive or share it lives on isn’t connected.`;
  if (code === 'EROFS') return `${at} is on a disk or share that is read-only.`;
  if (code === 'EBUSY') return `${at} is in use by another program. Try again in a moment.`;
  if (code === 'EXDEV') return `${at} is on a different disk, so it couldn’t be moved in one step.`;
  return undefined;
}

/**
 * A failure as full sentences. `app` is a download client or indexer implementation, a media server kind, or a
 * service name from the table above; `label` is what the person called their copy of it ("Living Room Plex").
 * Messages that are already written for people (most of what the clients throw) come back unchanged.
 */
export function explainFailure(err: unknown, app?: string, label?: string): string {
  const a = (app && APPS[app.toLowerCase()]) || FALLBACK;
  const name = label || a.name;
  const msg = sanitizeErrorMessage(err, 400).trim();
  const codes = codesOf(err);
  const host = hostOf(err, msg);
  const at = host ? ` at ${host}` : '';
  const checkAddress = `Check that it’s running and that the address and port in ${a.where} are right.`;

  if (typeof (err as { syscall?: unknown } | null)?.syscall === 'string' || typeof (err as { path?: unknown } | null)?.path === 'string') {
    const path = (err as { dest?: string; path?: string }).dest ?? (err as { path?: string }).path;
    for (const c of codes) { const f = explainFile(c, path); if (f) return f; }
  }

  // An answer over HTTP means the connection itself was fine: a URL or body that mentions a certificate is not a certificate failure.
  const answered = (err as { url?: unknown } | null)?.url !== undefined && typeof (err as { status?: unknown }).status === 'number';
  const status = answered
    ? (err as { status: number }).status
    : Number(msg.match(/\b(?:HTTP|answered|failed \(|error)\s?(\d{3})\b/)?.[1] ?? 0);
  const signIn = status === 401 || /wrong username or password|api key rejected|incorrect user credentials/i.test(msg);
  if (codes.some((c) => TLS.test(c)) || (!status && !signIn && /certificate|self.signed/i.test(msg))) {
    return `${name}’s security certificate wasn’t accepted${at}. Give it a certificate from a trusted authority, or have the machine MUSE runs on trust the authority that issued it.`;
  }
  if (codes.includes('ENOTFOUND') || codes.includes('EAI_AGAIN')) {
    return `The address for ${name}${host ? ` (${host})` : ''} couldn’t be found. Check the spelling in ${a.where}. A Docker container name only works when both containers share a network; otherwise use the machine’s IP address.`;
  }
  if (codes.includes('ECONNREFUSED')) {
    return `Nothing is accepting connections${at}. ${name} may be stopped, or the port in ${a.where} may be wrong.${a.up ? ` ${a.up}` : ''}`;
  }
  if (codes.includes('EHOSTUNREACH') || codes.includes('ENETUNREACH')) {
    return `There is no network route to ${name}${at}. The machine may be off, or on a network MUSE can’t see (a VPN or a separate Docker network).`;
  }
  if (codes.some((c) => c === 'ECONNRESET' || c === 'EPIPE' || c === 'UND_ERR_SOCKET')) {
    return `${name} closed the connection${at} before answering. This often means the address uses http:// where https:// is needed, or the other way round.`;
  }
  if (codes.some((c) => c === 'ETIMEDOUT' || c.endsWith('_TIMEOUT')) || /^Timed out/i.test(msg)) {
    return `${name} didn’t answer in time${at}. It may be busy, asleep, or behind a firewall that drops the connection.`;
  }

  if (signIn) return `${name} rejected the sign-in. ${a.auth}`;
  if (status === 403) return `${name} refused the request. ${a.forbidden ?? a.auth}`;
  if (status === 404) return `Something answered${at}, but not where ${name} was expected. ${a.notFound ?? `Check the URL in ${a.where}, including any base path.`}`;
  if (status === 429) return `${name} is limiting how often MUSE can ask. MUSE slows down on its own; this clears without you doing anything unless it keeps coming back.`;
  if (status === 502 || status === 503 || status === 504) return `${name} isn’t answering through its proxy (HTTP ${status}). It is usually still starting, stopped, or the reverse proxy in front of it can’t reach it.`;
  if (status >= 500) return `${name} ran into an error of its own (HTTP ${status}). Its own log will say why; MUSE’s settings are probably fine.`;
  if (status >= 400) return `${name} answered with an error (HTTP ${status}). Check its settings in ${a.where}.`;

  if (/^Can't reach|fetch failed|network/i.test(msg) || err instanceof TypeError) return `${name} couldn’t be reached${at}. ${checkAddress}${a.up ? ` ${a.up}` : ''}`;
  return sentence(msg || `${name} didn’t respond`);
}
