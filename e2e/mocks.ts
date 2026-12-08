// Stand-ins for an indexer (Torznab), qBittorrent and Plex, so e2e can run the whole download flow offline.
// Every torrent sent here "finishes" at once, from a release folder made in the system temp dir.
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const RELEASE = 'Quiet.Harbour.2003.1080p.WEB-DL.DDP5.1.H.264-GRP';
const HASH = 'c'.repeat(40);
const downloads = join(tmpdir(), 'muse-e2e-downloads');
await mkdir(join(downloads, RELEASE), { recursive: true });
await writeFile(join(downloads, RELEASE, `${RELEASE}.mkv`), Buffer.alloc(4096));

const added = new Set<string>();
const plexRefreshes: string[] = [];
const body = (req: import('node:http').IncomingMessage) => new Promise<string>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => ok(s)); });

createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://mock');
  const send = (status: number, text: string, type = 'text/plain', headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(text); };
  if (u.pathname === '/torznab/api') {
    if (u.searchParams.get('t') === 'caps') return send(200, '<caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"/></categories></caps>', 'application/xml');
    return send(200, `<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>${RELEASE}</title><guid>${HASH}</guid>
      <link>magnet:?xt=urn:btih:${HASH}</link><size>6000000000</size><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><category>2000</category>
      <torznab:attr name="seeders" value="80"/><torznab:attr name="infohash" value="${HASH}"/></item></channel></rss>`, 'application/xml');
  }
  if (u.pathname === '/qbit/api/v2/auth/login') return send(200, 'Ok.', 'text/plain', { 'set-cookie': 'SID=e2e; path=/' });
  if (u.pathname === '/qbit/api/v2/app/version') return send(200, 'v5.0.0');
  if (u.pathname === '/qbit/api/v2/torrents/add') {
    const hash = (await body(req)).match(/btih:(\w+)/)?.[1];
    if (hash) added.add(hash.toLowerCase());
    return send(200, 'Ok.');
  }
  if (u.pathname === '/qbit/api/v2/torrents/info') {
    return send(200, JSON.stringify([...added].map((hash) => ({ hash, name: RELEASE, size: 6e9, completed: 6e9, progress: 1, eta: 0, state: 'uploading', save_path: downloads, category: 'muse', ratio: 0 }))), 'application/json');
  }
  if (u.pathname === '/qbit/api/v2/torrents/delete') return send(200, '');

  // Plex: one movie section holding every folder; partial-scan requests are recorded for the test to read back.
  const plex = (container: object) => send(200, JSON.stringify({ MediaContainer: container }), 'application/json');
  if (u.pathname.startsWith('/plex/') && u.searchParams.get('X-Plex-Token') !== 'e2e' && req.headers['x-plex-token'] !== 'e2e') return send(401, 'unauthorized');
  if (u.pathname === '/plex/identity') return plex({ machineIdentifier: 'e2e', version: '1.41.0' });
  if (u.pathname === '/plex/library/sections') return plex({ Directory: [{ key: '1', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', Location: [{ path: '/' }] }] });
  if (u.pathname === '/plex/library/sections/1/all') return plex({ Metadata: [], totalSize: 0 });
  if (u.pathname === '/plex/library/sections/1/refresh') { plexRefreshes.push(u.searchParams.get('path') ?? ''); return send(200, ''); }
  if (u.pathname === '/plex/status/sessions') return plex({ Metadata: [] });
  if (u.pathname === '/plex-refreshes') return send(200, JSON.stringify(plexRefreshes), 'application/json');
  return send(404, 'not found');
}).listen(4200, '127.0.0.1');
