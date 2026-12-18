// Moves a browser that opened MUSE at http://<LAN IP>:<port> over to its own HTTPS name (<id>.lan.muse360.tv, same
// port), so features that need a secure page work (the Picture-in-Picture mini player and others). The server gets the
// name and certificate through the MUSE aggregator; traffic stays on the LAN. If the name doesn't reach us (a router
// blocking public names that point at private addresses), we stay on plain HTTP and don't try again for a day.
import { desktopBridge } from './desktop.ts';

const SKIP_KEY = 'muse.localHttps.skipUntil';
const DAY = 86_400_000;

/** Same rule as the server: RFC 1918 and CGNAT IPv4. */
export function isPrivateIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some((n) => n > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

const post = (path: string, body?: unknown) =>
  fetch(`api${path}`, body === undefined ? { method: 'POST' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** On the HTTPS side: trade the one-time code in `?museHandoff=` for a session, then drop it from the address bar. */
export async function claimLocalHttpsHandoff() {
  const u = new URL(window.location.href);
  const code = u.searchParams.get('museHandoff');
  if (!code) return;
  u.searchParams.delete('museHandoff');
  window.history.replaceState(null, '', u.href);
  await post('/auth/local-https/claim', { code }).catch(() => undefined);
}

/** On the plain-HTTP side: register the address we were reached on, check the HTTPS name works, and move over. */
export async function upgradeToLocalHttps() {
  const { protocol, hostname, port, pathname, hash } = window.location;
  if (protocol !== 'http:' || !isPrivateIpv4(hostname) || desktopBridge()) return;
  try {
    if (Number(localStorage.getItem(SKIP_KEY)) > Date.now()) return;
  } catch { /* storage blocked: just try */ }
  try {
    // Not signed in (401) or turned off (501): nothing to do until next time.
    const res = await post('/me/local-https', { ip: hostname });
    if (!res.ok) return;
    const { host, ready } = (await res.json()) as { host: string; ready: boolean };
    if (!ready || !host) return;
    const origin = `https://${host}${port ? `:${port}` : ''}`;
    const reachable = await fetch(`${origin}/api/auth/local-https/ping`, { cache: 'no-store', signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
    if (!reachable) {
      try { localStorage.setItem(SKIP_KEY, String(Date.now() + DAY)); } catch { /* ignore */ }
      return;
    }
    const h = await post('/me/local-https/handoff');
    if (!h.ok) return;
    const { code } = (await h.json()) as { code: string };
    window.location.replace(`${origin}${pathname}?museHandoff=${encodeURIComponent(code)}${hash}`);
  } catch {
    // Any hiccup leaves the page as it is.
  }
}
