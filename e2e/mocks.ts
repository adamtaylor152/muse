// Stand-ins for an indexer (Torznab), qBittorrent, Plex, plex.tv, and Jellyfin so e2e runs offline.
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
const plexFixMatches: { key: string; guid: string; name?: string }[] = [];
const plexLabelUpdates: { sectionKey: string; id: string; labels: string[]; removed: string[] }[] = [];
let plexWebhooks = ['https://thirdparty.example/hook'];
const plexSharesByServer = new Map<string, { id: string; userId: number; username: string; email: string; acceptedAt: number; libraryIds: number[] }[]>();
const plexSharingSettingsCalls: { kind: 'create' | 'friend'; target: string; settings: Record<string, string> }[] = [];

let jfQuickConnectApproved = false;
const jfUserPolicy: Record<string, unknown> = {
  IsAdministrator: false,
  IsDisabled: false,
  EnableAllFolders: true,
  EnabledFolders: [],
};

const body = (req: import('node:http').IncomingMessage) => new Promise<string>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => ok(s)); });

createServer(async (req, res) => {
  const u = new URL(req.url!, 'http://mock');
  const send = (status: number, text: string, type = 'text/plain', headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': type, ...headers }); res.end(text); };

  // ---------- Torznab indexer ----------
  if (u.pathname === '/torznab/api') {
    if (u.searchParams.get('t') === 'caps') return send(200, '<caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q"/></searching><categories><category id="2000" name="Movies"/></categories></caps>', 'application/xml');
    return send(200, `<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item><title>${RELEASE}</title><guid>${HASH}</guid>
      <link>magnet:?xt=urn:btih:${HASH}</link><size>6000000000</size><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate><category>2000</category>
      <torznab:attr name="seeders" value="80"/><torznab:attr name="infohash" value="${HASH}"/></item></channel></rss>`, 'application/xml');
  }

  // ---------- qBittorrent ----------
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

  // ---------- Plex Media Server ----------
  const plex = (container: object) => send(200, JSON.stringify({ MediaContainer: container }), 'application/json');
  if (u.pathname.startsWith('/plex/') && u.searchParams.get('X-Plex-Token') !== 'e2e' && req.headers['x-plex-token'] !== 'e2e') return send(401, 'unauthorized');
  if (u.pathname === '/plex/identity') return plex({ machineIdentifier: 'e2e', version: '1.41.0' });
  if (u.pathname === '/plex/library/sections') return plex({ Directory: [{ key: '1', title: 'Movies', type: 'movie', agent: 'tv.plex.agents.movie', Location: [{ path: '/' }] }] });
  if (u.pathname === '/plex/library/sections/1/all' && req.method === 'GET') return plex({ Metadata: [], totalSize: 0 });
  // One collection, holding a title Muse has not matched (the move-in check lists it and leaves it out).
  if (u.pathname === '/plex/library/sections/1/collections') return plex({ Metadata: [{ ratingKey: '7001', title: 'Mock shelf', subtype: 'movie', childCount: 1 }] });
  if (u.pathname === '/plex/library/collections/7001/children') return plex({ Metadata: [{ ratingKey: '7002' }] });
  if (u.pathname === '/plex/library/sections/1/all' && req.method === 'PUT') {
    const labels: string[] = [];
    const removed: string[] = [];
    for (const [k, v] of u.searchParams.entries()) {
      if (/^label\[\d+\]\.tag\.tag$/.test(k)) labels.push(v);
      if (k === 'label[].tag.tag-') removed.push(v);
    }
    plexLabelUpdates.push({ sectionKey: '1', id: u.searchParams.get('id') ?? '', labels, removed });
    return plex({});
  }
  if (u.pathname === '/plex/library/sections/1/refresh') { plexRefreshes.push(u.searchParams.get('path') ?? ''); return send(200, ''); }
  if (u.pathname === '/plex/status/sessions') return plex({ Metadata: [] });
  if (u.pathname === '/plex/activities') {
    return plex({
      Activity: [{ uuid: 'e2e-act-1', type: 'library.update.section', title: 'Scanning Movies', subtitle: 'Quiet Harbour', progress: 50, cancellable: true }],
    });
  }
  const metaMatch = /^\/plex\/library\/metadata\/([^/]+)$/.exec(u.pathname);
  if (metaMatch) {
    return plex({
      Metadata: [{
        ratingKey: decodeURIComponent(metaMatch[1]!),
        librarySectionID: '1',
        type: 'movie',
        title: 'Quiet Harbour',
        year: 2003,
        Label: [{ tag: 'old-label' }],
      }],
    });
  }
  const matchesReq = /^\/plex\/library\/metadata\/([^/]+)\/matches$/.exec(u.pathname);
  if (matchesReq) {
    return plex({
      SearchResult: [
        { guid: 'plex://movie/5d776825880197001ec903c4', name: 'Quiet Harbour', year: 2003, score: 99, summary: 'Verified mock match.' },
      ],
    });
  }
  const fixMatchReq = /^\/plex\/library\/metadata\/([^/]+)\/match$/.exec(u.pathname);
  if (fixMatchReq && req.method === 'PUT') {
    plexFixMatches.push({
      key: decodeURIComponent(fixMatchReq[1]!),
      guid: u.searchParams.get('guid') ?? '',
      name: u.searchParams.get('name') ?? undefined,
    });
    return plex({});
  }

  // ---------- Second Plex Media Server (for multi-server sharing tests) ----------
  if (u.pathname.startsWith('/plex2/') && u.searchParams.get('X-Plex-Token') !== 'e2e' && req.headers['x-plex-token'] !== 'e2e') return send(401, 'unauthorized');
  if (u.pathname === '/plex2/identity') return plex({ machineIdentifier: 'e2e-2', version: '1.41.0' });
  if (u.pathname === '/plex2/library/sections') return plex({ Directory: [{ key: '1', title: 'Kids Movies', type: 'movie', agent: 'tv.plex.agents.movie', Location: [{ path: '/' }] }] });
  if (u.pathname === '/plex2/library/sections/1/all') return plex({ Metadata: [], totalSize: 0 });
  if (u.pathname === '/plex2/status/sessions') return plex({ Metadata: [] });

  // ---------- plex.tv stand-in (MUSE_PLEX_TV_URL=http://127.0.0.1:4200/plextv) ----------
  if (u.pathname.startsWith('/plextv/') && !req.headers['x-plex-token'] && !u.searchParams.get('X-Plex-Token')) {
    return send(401, 'missing X-Plex-Token');
  }
  if (u.pathname === '/plextv/api/v2/user' && req.method === 'GET') {
    return send(200, JSON.stringify({ id: 1, uuid: 'e2e-owner', username: 'e2e_rbac_admin', email: 'admin@e2e.local' }), 'application/json');
  }
  if (u.pathname === '/plextv/api/v2/resources' && req.method === 'GET') {
    return send(200, JSON.stringify([
      {
        name: 'Mock Plex Primary',
        provides: 'server',
        clientIdentifier: 'e2e',
        owned: true,
        accessToken: 'e2e',
        connections: [{ uri: 'http://127.0.0.1:4200/plex', protocol: 'http', local: true, relay: false }],
      },
      {
        name: 'Mock Plex Kids',
        provides: 'server',
        clientIdentifier: 'e2e-2',
        owned: true,
        accessToken: 'e2e',
        connections: [{ uri: 'http://127.0.0.1:4200/plex2', protocol: 'http', local: true, relay: false }],
      },
    ]), 'application/json');
  }
  if (u.pathname === '/plextv/api/v2/user/webhooks' && req.method === 'GET') {
    return send(200, JSON.stringify(plexWebhooks.map((url) => ({ url }))), 'application/json');
  }
  if (u.pathname === '/plextv/api/v2/user/webhooks' && req.method === 'POST') {
    const params = new URLSearchParams(await body(req));
    plexWebhooks = params.getAll('urls[]').filter(Boolean);
    return send(200, JSON.stringify(plexWebhooks.map((url) => ({ url }))), 'application/json');
  }
  if (u.pathname === '/plextv/api/v2/friends') {
    return send(200, JSON.stringify([]), 'application/json');
  }
  if (u.pathname === '/plextv/api/home/users') {
    return send(200, '<MediaContainer size="0"></MediaContainer>', 'application/xml');
  }
  const plexTvServer = /^\/plextv\/api\/servers\/([^/]+)$/.exec(u.pathname);
  if (plexTvServer && req.method === 'GET') {
    const mid = decodeURIComponent(plexTvServer[1]!);
    const libTitle = mid === 'e2e-2' ? 'Kids Movies' : 'Movies';
    return send(
      200,
      `<MediaContainer><Server machineIdentifier="${mid}"><Section id="101" key="1" title="${libTitle}" type="movie"/><Section id="102" key="2" title="TV Shows" type="show"/></Server></MediaContainer>`,
      'application/xml',
    );
  }
  const plexTvShares = /^\/plextv\/api\/servers\/([^/]+)\/shared_servers$/.exec(u.pathname);
  if (plexTvShares && req.method === 'GET') {
    const mid = decodeURIComponent(plexTvShares[1]!);
    const list = plexSharesByServer.get(mid) ?? [];
    const xml = list.map((s) => {
      const secs = [
        { id: 101, key: '1' },
        { id: 102, key: '2' },
      ].map((sec) => `<Section id="${sec.id}" key="${sec.key}" shared="${s.libraryIds.includes(sec.id) ? '1' : '0'}"/>`).join('');
      return `<SharedServer id="${s.id}" userID="${s.userId}" username="${s.username}" email="${s.email}" acceptedAt="${s.acceptedAt}">${secs}</SharedServer>`;
    }).join('');
    return send(200, `<MediaContainer>${xml}</MediaContainer>`, 'application/xml');
  }
  if (plexTvShares && req.method === 'POST') {
    const mid = decodeURIComponent(plexTvShares[1]!);
    const parsed = JSON.parse(await body(req)) as {
      shared_server?: { invited_id?: number; invited_email?: string; library_section_ids?: number[] };
      sharing_settings?: Record<string, string>;
    };
    const list = plexSharesByServer.get(mid) ?? [];
    const ss = parsed.shared_server ?? {};
    list.push({
      id: `share-${list.length + 1}`,
      userId: ss.invited_id ?? 5001,
      username: ss.invited_email ?? String(ss.invited_id ?? 'friend'),
      email: ss.invited_email ?? 'member@e2e.local',
      acceptedAt: Math.floor(Date.now() / 1000),
      libraryIds: ss.library_section_ids ?? [],
    });
    plexSharesByServer.set(mid, list);
    if (parsed.sharing_settings && Object.keys(parsed.sharing_settings).length) {
      plexSharingSettingsCalls.push({ kind: 'create', target: mid, settings: parsed.sharing_settings });
    }
    return send(200, '<MediaContainer/>', 'application/xml');
  }
  const plexTvShareUpdate = /^\/plextv\/api\/servers\/([^/]+)\/shared_servers\/([^/]+)$/.exec(u.pathname);
  if (plexTvShareUpdate && (req.method === 'PUT' || req.method === 'DELETE')) {
    const mid = decodeURIComponent(plexTvShareUpdate[1]!);
    const shareId = decodeURIComponent(plexTvShareUpdate[2]!);
    const list = plexSharesByServer.get(mid) ?? [];
    if (req.method === 'DELETE') {
      plexSharesByServer.set(mid, list.filter((s) => s.id !== shareId));
    } else {
      const parsed = JSON.parse(await body(req)) as { shared_server?: { library_section_ids?: number[] } };
      const hit = list.find((s) => s.id === shareId);
      if (hit) hit.libraryIds = parsed.shared_server?.library_section_ids ?? [];
    }
    return send(200, '<MediaContainer/>', 'application/xml');
  }
  const plexTvFriend = /^\/plextv\/api\/friends\/([^/]+)$/.exec(u.pathname);
  if (plexTvFriend && req.method === 'PUT') {
    const settings: Record<string, string> = {};
    for (const [k, v] of u.searchParams.entries()) settings[k] = v;
    plexSharingSettingsCalls.push({ kind: 'friend', target: decodeURIComponent(plexTvFriend[1]!), settings });
    return send(200, '<MediaContainer/>', 'application/xml');
  }

  // ---------- Jellyfin Media Server ----------
  if (u.pathname === '/jellyfin/System/Info/Public' || u.pathname === '/jellyfin/System/Info') {
    return send(200, JSON.stringify({ ServerName: 'Mock Jellyfin', Version: '10.10.3', Id: 'jf-e2e-1' }), 'application/json');
  }
  if (u.pathname === '/jellyfin/Library/VirtualFolders') {
    return send(200, JSON.stringify([{ Name: 'Movies', CollectionType: 'movies', ItemId: 'jf-lib-1', Locations: ['/movies'] }]), 'application/json');
  }
  if (u.pathname === '/jellyfin/Users') {
    return send(200, JSON.stringify([{ Id: 'jf-user-1', Name: 'jf_quick_user', Policy: jfUserPolicy }]), 'application/json');
  }
  if (u.pathname === '/jellyfin/Users/jf-user-1' && req.method === 'GET') {
    return send(200, JSON.stringify({ Id: 'jf-user-1', Name: 'jf_quick_user', Policy: jfUserPolicy }), 'application/json');
  }
  if (u.pathname === '/jellyfin/Users/jf-user-1/Policy' && req.method === 'POST') {
    Object.assign(jfUserPolicy, JSON.parse(await body(req)));
    return send(204, '');
  }
  if (u.pathname === '/jellyfin/Sessions') {
    return send(200, JSON.stringify([]), 'application/json');
  }
  if (u.pathname === '/jellyfin/Items' || u.pathname === '/jellyfin/Users/jf-user-1/Items') {
    return send(200, JSON.stringify({ Items: [], TotalRecordCount: 0 }), 'application/json');
  }
  if (u.pathname === '/jellyfin/QuickConnect/Enabled') {
    return send(200, JSON.stringify(true), 'application/json');
  }
  if (u.pathname === '/jellyfin/QuickConnect/Initiate' && req.method === 'POST') {
    jfQuickConnectApproved = false;
    return send(200, JSON.stringify({ Secret: 'qc-secret-e2e', Code: '482910', Authenticated: false }), 'application/json');
  }
  if (u.pathname === '/jellyfin/QuickConnect/Connect') {
    return send(200, JSON.stringify({ Secret: u.searchParams.get('secret') ?? 'qc-secret-e2e', Code: '482910', Authenticated: jfQuickConnectApproved }), 'application/json');
  }
  if (u.pathname === '/jellyfin/Users/AuthenticateWithQuickConnect' && req.method === 'POST') {
    if (!jfQuickConnectApproved) return send(401, JSON.stringify({ error: 'Not approved' }), 'application/json');
    return send(200, JSON.stringify({
      AccessToken: 'jf-user-tok-e2e',
      User: { Id: 'jf-user-1', Name: 'jf_quick_user', Policy: jfUserPolicy },
    }), 'application/json');
  }
  if (u.pathname === '/jellyfin-qc-approve' && req.method === 'POST') {
    jfQuickConnectApproved = true;
    return send(200, JSON.stringify({ approved: true }), 'application/json');
  }

  // ---------- Test inspection & reset helpers ----------
  if (u.pathname === '/reset-ops' && req.method === 'POST') {
    plexFixMatches.length = 0;
    plexLabelUpdates.length = 0;
    plexWebhooks = ['https://thirdparty.example/hook'];
    plexSharesByServer.clear();
    plexSharingSettingsCalls.length = 0;
    jfQuickConnectApproved = false;
    return send(200, JSON.stringify({ ok: true }), 'application/json');
  }
  if (u.pathname === '/plex-refreshes') return send(200, JSON.stringify(plexRefreshes), 'application/json');
  if (u.pathname === '/plex-ops-state') {
    return send(200, JSON.stringify({
      fixMatches: plexFixMatches,
      labelUpdates: plexLabelUpdates,
      webhooks: plexWebhooks,
      sharingSettingsCalls: plexSharingSettingsCalls,
    }), 'application/json');
  }
  return send(404, 'not found');
}).listen(Number(process.env.E2E_MOCK_PORT ?? 4200), '127.0.0.1');
