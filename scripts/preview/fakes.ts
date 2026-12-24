// Stand-ins for an indexer and two download clients, so the design preview (scripts/preview/seed.ts) shows real search
// results and downloads in progress. Never talks to the internet: releases are invented from the search words, and
// "downloads" are empty sparse files that appear in .preview/downloads when they finish.
//   /newznab/api, /torznab/api   Newznab and Torznab (search by words, season and episode)
//   /sab/api                     SABnzbd
//   /qbt/api/v2/...              qBittorrent
// Usage: node scripts/preview/fakes.ts   (port 4180; state kept in .preview/fakes.json). Not 4190: fetch refuses that port.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, ftruncateSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { filmFile, PLEX_FILMS } from './plex-films.ts';

const ROOT = resolve(import.meta.dirname, '../../.preview');
const DOWNLOADS = join(ROOT, 'downloads');
const STATE = join(ROOT, 'fakes.json');
const PORT = Number(process.env.FAKES_PORT ?? 4180);
const GB = 1024 ** 3;

// ---------- Releases ----------
type Variant = { tags: string; group: string; gb: [number, number]; movieOnly?: boolean; tvOnly?: boolean; lang?: string };
// Group names are made up, and no streaming service is named.
// ponytail: sizes are a tenth of a feature film's, because the demo's films are mostly shorts; the fakes don't know runtimes.
const VARIANTS: Variant[] = [
  { tags: '2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.7.1.Atmos', group: 'MERIDIAN', gb: [55, 75], movieOnly: true },
  { tags: '2160p.BluRay.x265.10bit.HDR10.DTS-HD.MA.5.1', group: 'KESTREL', gb: [18, 30] },
  { tags: '2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.H.265', group: 'LUMEN', gb: [12, 22] },
  { tags: '2160p.WEB-DL.DDP5.1.HDR10Plus.H.265', group: 'ATLAS', gb: [10, 16], tvOnly: true },
  { tags: '1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1', group: 'MERIDIAN', gb: [25, 35], movieOnly: true },
  { tags: '1080p.BluRay.x264.DTS-HD.MA.5.1', group: 'NORTHWIND', gb: [10, 16] },
  { tags: '1080p.WEB-DL.DD5.1.H.264', group: 'QUILL', gb: [5, 8] },
  { tags: '1080p.WEB-DL.DDP5.1.Atmos.H.264', group: 'LUMEN', gb: [4, 7] },
  { tags: '1080p.WEBRip.x265.10bit.AAC5.1', group: 'PIXELFOX', gb: [1.6, 3] },
  { tags: 'REPACK.1080p.WEB-DL.DDP5.1.H.264', group: 'QUILL', gb: [4, 7] },
  { tags: '1080p.BluRay.x264.DTS', group: 'HALCYON', gb: [8, 12], lang: 'GERMAN.DL' },
  { tags: '1080p.WEB-DL.DDP5.1.H.264', group: 'BRISE', gb: [4, 6], lang: 'MULTi.FRENCH' },
  { tags: '720p.BluRay.x264.DTS', group: 'NORTHWIND', gb: [4, 7] },
  { tags: '720p.HDTV.x264', group: 'TIDEWATER', gb: [0.8, 1.6], tvOnly: true },
  { tags: '720p.WEB-DL.DD5.1.H.264', group: 'QUILL', gb: [1.5, 3] },
  { tags: '480p.DVDRip.XviD.MP3', group: 'OLDREEL', gb: [0.7, 1.4] },
  { tags: '2160p.WEB-DL.AV1.Opus.5.1', group: 'ATLAS', gb: [6, 10] },
];

/** Small deterministic random numbers, so the same search shows the same results. */
function rng(seed: string) {
  let h = createHash('sha1').update(seed).digest().readUInt32LE(0) || 1;
  return () => ((h = (h ^ (h << 13)) >>> 0, h = (h ^ (h >>> 17)) >>> 0, h = (h ^ (h << 5)) >>> 0) / 0xffffffff);
}
const dotted = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’]/g, '').replace(/[^A-Za-z0-9]+/g, '.').replace(/^\.|\.$/g, '');
const pad = (n: number) => String(n).padStart(2, '0');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

type Item = { title: string; size: number; date: Date; cat: number; seeders: number; peers: number; grabs: number; free: boolean };

function releases(q: string, season?: number, ep?: number, kind?: 'movie' | 'tv'): Item[] {
  if (!q.trim()) return []; // the RSS feed stays empty: the preview only downloads what you ask for
  const tv = kind === 'tv' || season !== undefined || /\bS\d{1,2}(E\d{1,3})?\b/i.test(q);
  const r = rng(`${q}|${season}|${ep}`);
  const name = dotted(q);
  const suffix = season === undefined ? '' : ep === undefined ? `.S${pad(season)}` : `.S${pad(season)}E${pad(ep)}`;
  const pool = VARIANTS.filter((v) => !(tv ? v.movieOnly : v.tvOnly));
  return pool.filter(() => r() > 0.22).map((v) => {
    const pack = season !== undefined && ep === undefined;
    const size = (v.gb[0] + r() * (v.gb[1] - v.gb[0])) * GB * (pack ? 8 : tv ? 0.35 : 0.1);
    const seeders = Math.round(r() ** 2 * 900);
    return {
      title: [name + suffix, v.lang, v.tags].filter(Boolean).join('.') + `-${v.group}`,
      size: Math.round(size),
      date: new Date(Date.now() - r() * (tv ? 120 : 700) * 86_400_000),
      cat: tv ? (v.tags.startsWith('2160p') ? 5045 : v.tags.startsWith('480p') ? 5030 : 5040) : (v.tags.startsWith('2160p') ? 2045 : v.tags.startsWith('480p') ? 2030 : 2040),
      seeders, peers: seeders + Math.round(r() * 60), grabs: Math.round(r() * 4000), free: r() > 0.85,
    };
  });
}

function caps() {
  return `<?xml version="1.0" encoding="UTF-8"?><caps><server title="Preview indexer"/><limits max="100" default="100"/>
<searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q"/></searching>
<categories><category id="2000" name="Movies"><subcat id="2030" name="SD"/><subcat id="2040" name="HD"/><subcat id="2045" name="UHD"/></category>
<category id="5000" name="TV"><subcat id="5030" name="SD"/><subcat id="5040" name="HD"/><subcat id="5045" name="UHD"/></category></categories></caps>`;
}

function feed(items: Item[], torrent: boolean) {
  const ns = torrent ? 'torznab' : 'newznab';
  const body = items.map((i) => {
    const hash = createHash('sha1').update(i.title).digest('hex');
    const url = torrent ? `magnet:?xt=urn:btih:${hash}&amp;dn=${encodeURIComponent(i.title)}` : `http://127.0.0.1:${PORT}/nzb/${Buffer.from(i.title).toString('base64url')}.nzb`;
    const attrs: [string, string | number][] = [['category', i.cat], ['size', i.size], ...(torrent
      ? [['seeders', i.seeders], ['peers', i.peers], ['infohash', hash], ['downloadvolumefactor', i.free ? 0 : 1], ['uploadvolumefactor', 1]] as [string, number | string][]
      : [['grabs', i.grabs]] as [string, number][])];
    return `<item><title>${esc(i.title)}</title><guid isPermaLink="false">${hash}</guid><link>${url}</link><pubDate>${i.date.toUTCString()}</pubDate>
<enclosure url="${url}" length="${i.size}" type="${torrent ? 'application/x-bittorrent' : 'application/x-nzb'}"/>${attrs.map(([k, v]) => `<${ns}:attr name="${k}" value="${v}"/>`).join('')}</item>`;
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:${ns}="http://${ns}.com/schemas/2015/feed"><channel><title>Preview</title>${body}</channel></rss>`;
}

// ---------- Downloads ----------
type Download = { id: string; client: 'sab' | 'qbt'; name: string; size: number; start: number; ms: number; stall?: boolean; removed?: boolean };
const state: { downloads: Download[] } = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { downloads: [] };
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 1));

function sizeFromName(name: string) {
  const tv = /S\d{2}E\d{2}/i.test(name);
  const v = VARIANTS.find((x) => name.includes(x.tags)) ?? VARIANTS[6]!;
  return Math.round((v.gb[0] + v.gb[1]) / 2 * GB * (tv ? 0.35 : /\.S\d{2}\./.test(name) ? 3 : 0.1));
}

function add(client: Download['client'], id: string, name: string) {
  const r = rng(name);
  // Most finish in 3 to 12 minutes, so the queue has something moving while you look around.
  state.downloads.push({ id, client, name, size: sizeFromName(name), start: Date.now(), ms: (3 + r() * 9) * 60_000, stall: client === 'qbt' && r() > 0.85 });
  save();
}

const progress = (d: Download) => (d.stall ? 0.12 : Math.min(1, (Date.now() - d.start) / d.ms));

/** A finished download leaves an empty (sparse) video file of the right size where the client says it is. */
function finish(d: Download) {
  const dir = join(DOWNLOADS, d.name);
  const file = join(dir, `${d.name}.mkv`);
  if (existsSync(file)) return;
  mkdirSync(dir, { recursive: true });
  const fd = openSync(file, 'w');
  ftruncateSync(fd, d.size);
  closeSync(fd);
}
const live = (client: Download['client']) => state.downloads.filter((d) => d.client === client && !d.removed).map((d) => {
  const p = progress(d);
  if (p >= 1) finish(d);
  return { d, p };
});

function sab(qs: URLSearchParams) {
  const mode = qs.get('mode');
  if (mode === 'version') return { version: '4.4.0' };
  if (mode === 'addurl') {
    const url = qs.get('name') ?? '';
    const name = Buffer.from(url.split('/nzb/')[1]?.replace(/\.nzb$/, '') ?? '', 'base64url').toString() || qs.get('nzbname') || 'Unknown';
    const id = `SABnzbd_nzo_${createHash('sha1').update(name + Date.now()).digest('hex').slice(0, 10)}`;
    add('sab', id, name);
    return { status: true, nzo_ids: [id] };
  }
  if (qs.get('name') === 'delete') {
    for (const d of state.downloads) if (d.id === qs.get('value')) d.removed = true;
    save();
    return { status: true, nzo_ids: [qs.get('value')] };
  }
  const items = live('sab');
  if (mode === 'queue') {
    return { queue: { slots: items.filter(({ p }) => p < 1).map(({ d, p }) => {
      const left = Math.round((d.ms * (1 - p)) / 1000);
      return { nzo_id: d.id, filename: d.name, cat: 'muse', mb: String(d.size / 1024 ** 2), mbleft: String((d.size * (1 - p)) / 1024 ** 2), percentage: String(Math.floor(p * 100)), status: 'Downloading', timeleft: `${Math.floor(left / 3600)}:${pad(Math.floor(left / 60) % 60)}:${pad(left % 60)}` };
    }) } };
  }
  if (mode === 'history') {
    return { history: { slots: items.filter(({ p }) => p >= 1).map(({ d }) => ({ nzo_id: d.id, name: d.name, category: 'muse', bytes: d.size, status: 'Completed', storage: join(DOWNLOADS, d.name) })) } };
  }
  return { status: false, error: `Unknown mode ${mode}` };
}

async function qbt(path: string, req: IncomingMessage, body: Buffer, res: ServerResponse) {
  if (path === 'auth/login') return res.writeHead(200, { 'set-cookie': 'SID=preview; path=/' }).end('Ok.');
  if (path === 'app/version') return res.end('v5.0.2');
  if (path === 'torrents/add') {
    const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] ?? '' } }).formData();
    for (const magnet of String(form.get('urls') ?? '').split('\n').filter(Boolean)) {
      const hash = /btih:([a-f0-9]{40})/i.exec(magnet)?.[1]?.toLowerCase();
      const name = new URLSearchParams(magnet.split('?')[1]).get('dn') ?? hash ?? 'Unknown';
      if (hash) add('qbt', hash, name);
    }
    return res.end('Ok.');
  }
  if (path === 'torrents/delete') {
    const hashes = new URLSearchParams(body.toString()).get('hashes')?.split('|') ?? [];
    for (const d of state.downloads) if (hashes.includes(d.id)) d.removed = true;
    save();
    return res.end('');
  }
  if (path.startsWith('torrents/info')) {
    return json(res, live('qbt').map(({ d, p }) => ({
      hash: d.id, name: d.name, size: d.size, completed: Math.round(d.size * p), progress: p, category: 'muse', save_path: DOWNLOADS, ratio: p >= 1 ? 0.4 : 0,
      eta: p >= 1 ? 8640000 : d.stall ? 8640000 : Math.round((d.ms * (1 - p)) / 1000), state: p >= 1 ? 'uploading' : d.stall ? 'stalledDL' : 'downloading',
    })));
  }
  res.writeHead(404).end();
}

const json = (res: ServerResponse, v: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));

// plex.tv for the owner's account (9001): four friends, and the "preview" server shared with three of them.
// Sharing changes last until the stand-in restarts.
const PLEX_STARTED = Date.now() - 40 * 60_000;
let plexStoppedAt = 0;
const plexCollections = new Map<string, string[]>();
const plexRatings = new Map<string, number>();
const FRIENDS = [[9002, 'sam'], [9003, 'jordan'], [9004, 'riley'], [9005, 'alex']] as const;
const PLEX_LIBS = [['101', '1', 'Movies', 'movie'], ['102', '2', 'TV Shows', 'show'], ['103', '3', 'Kids', 'movie']] as const;
let plexShares = [{ id: '1', userID: 9002, ids: ['101', '102'] }, { id: '2', userID: 9003, ids: ['101', '102', '103'] }, { id: '3', userID: 9004, ids: ['102'] }] as { id: string; userID: number; email?: string; ids: string[] }[];
// The owner's Plex Home: the owner (PIN 1234), Kids (little kid, no PIN) and Teen (teen, PIN 2222). Switching hands out preview-home-<id>.
const HOME = [[9001, 'owner', '1234', ''], [9010, 'Kids', '', 'little_kid'], [9011, 'Teen', '2222', 'teen']] as const;
function plexTv(path: string, method: string, body: string, res: ServerResponse, token = '', qs = new URLSearchParams()) {
  const xml = (inner: string) => res.writeHead(200, { 'content-type': 'application/xml' }).end(`<?xml version="1.0" encoding="UTF-8"?><MediaContainer>${inner}</MediaContainer>`);
  const friend = (id: number) => FRIENDS.find(([f]) => f === id);
  const profile = HOME.find(([id]) => token === `preview-home-${id}` && id !== 9001);
  if (path === '/api/v2/user') return json(res, profile ? { id: profile[0], uuid: `home${profile[0]}`, username: '', title: profile[1] } : { id: 9001, uuid: 'preview-owner', username: 'owner' });
  // The owner's own token for the preview server (Mark watched sends it to the stand-in Plex, which says yes to anything).
  if (path === '/api/v2/resources') return json(res, [{ name: 'Living Room Plex', provides: 'server', clientIdentifier: 'preview', owned: true, accessToken: 'preview', connections: [{ uri: `http://127.0.0.1:${PORT}/plex`, protocol: 'http', local: true, relay: false }] }]);
  if (path === '/api/v2/friends') return json(res, FRIENDS.map(([id, username]) => ({ id, uuid: `u${id}`, username, email: `${username}@example.test` })));
  if (path === '/api/home/users') return xml(HOME.map(([id, name, pin, limit]) => `<User id="${id}" uuid="home${id}" title="${name}" username="${id === 9001 ? name : ''}" email="${id === 9001 ? 'owner@example.test' : ''}" admin="${id === 9001 ? 1 : 0}" restricted="${limit ? 1 : 0}" restrictionProfile="${limit}" protected="${pin ? 1 : 0}"/>`).join(''));
  const sw = /^\/api\/home\/users\/(\d+)\/switch$/.exec(path);
  const to = sw && method === 'POST' ? HOME.find(([id]) => String(id) === sw[1]) : undefined;
  if (to) return to[2] && qs.get('pin') !== to[2] ? res.writeHead(401).end('<Response code="1041" status="Invalid PIN"/>') : xml(`<user id="${to[0]}" authenticationToken="${to[0] === 9001 ? 'preview-owner' : `preview-home-${to[0]}`}"/>`);
  if (path === '/api/servers/preview') return xml(`<Server name="Living Room Plex" machineIdentifier="preview">${PLEX_LIBS.map(([id, key, title, type]) => `<Section id="${id}" key="${key}" title="${title}" type="${type}"/>`).join('')}</Server>`);
  if (path === '/api/servers/preview/shared_servers' && method === 'GET') {
    return xml(plexShares.map((s) => {
      const f = friend(s.userID);
      return `<SharedServer id="${s.id}" userID="${s.userID}" username="${f?.[1] ?? ''}" email="${f ? `${f[1]}@example.test` : ''}" invitedEmail="${s.email ?? ''}" acceptedAt="${f ? 1700000000 : 0}">${
        PLEX_LIBS.map(([id, key, title]) => `<Section id="${id}" key="${key}" title="${title}" shared="${s.ids.includes(id) ? 1 : 0}"/>`).join('')}</SharedServer>`;
    }).join(''));
  }
  const b = body ? JSON.parse(body) : {};
  if (path === '/api/servers/preview/shared_servers' && method === 'POST') {
    plexShares.push({ id: String(Date.now()), userID: b.shared_server.invited_id ?? 0, email: b.shared_server.invited_email, ids: b.shared_server.library_section_ids.map(String) });
    return xml('');
  }
  const id = /^\/api\/servers\/preview\/shared_servers\/(\w+)$/.exec(path)?.[1];
  if (id && method === 'PUT') { plexShares.find((s) => s.id === id)!.ids = b.shared_server.library_section_ids.map(String); return xml(''); }
  if (id && method === 'DELETE') { plexShares = plexShares.filter((s) => s.id !== id); return xml(''); }
  res.writeHead(404).end();
}

mkdirSync(DOWNLOADS, { recursive: true });
const plexFilm = ([key, title, year, tmdb, minutes]: (typeof PLEX_FILMS)[number]) => ({
  ratingKey: key, type: 'movie', title, year, duration: minutes * 60_000, Guid: [{ id: `tmdb://${tmdb}` }], Media: [{ Part: [{ file: filmFile(title, year) }] }],
});

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  const qs = url.searchParams;
  try {
    if (/^\/(newznab|torznab)\/api$/.test(url.pathname)) {
      const torrent = url.pathname.startsWith('/torznab');
      const t = qs.get('t');
      if (t === 'caps') return res.writeHead(200, { 'content-type': 'application/xml' }).end(caps());
      const n = (k: string) => (qs.get(k) ? Number(qs.get(k)) : undefined);
      const items = releases(qs.get('q') ?? '', n('season'), n('ep'), t === 'movie' ? 'movie' : t === 'tvsearch' ? 'tv' : undefined);
      return res.writeHead(200, { 'content-type': 'application/xml' }).end(feed(items, torrent));
    }
    if (url.pathname.startsWith('/nzb/')) return res.writeHead(200, { 'content-type': 'application/x-nzb' }).end('<?xml version="1.0"?><nzb/>');
    if (url.pathname === '/sab/api') return json(res, sab(qs));
    // A Plex server with nothing playing and one small Movies library of films MUSE doesn't have (the seeded plays belong to it; the history is made up).
    if (url.pathname === '/plex/library/sections') return json(res, { MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie', updatedAt: 1, Location: [{ path: '/plex/movies' }] }] } });
    if (url.pathname === '/plex/library/sections/1/all') {
      // Asked only for what someone has watched (unwatched=0): nothing, so the seeded history stays as it is.
      const list = Number(req.headers['x-plex-container-start'] ?? qs.get('X-Plex-Container-Start') ?? 0) || qs.get('unwatched') === '0' ? []
        : PLEX_FILMS.map(plexFilm).map((m) => (plexRatings.has(String(m.ratingKey)) ? { ...m, userRating: plexRatings.get(String(m.ratingKey)) } : m));
      return json(res, { MediaContainer: { totalSize: PLEX_FILMS.length, size: list.length, Metadata: list } });
    }
    // Sam is watching Sita Sings the Blues in the living room, until someone stops it (it starts again 5 minutes later).
    if (url.pathname === '/plex/status/sessions') {
      const on = Date.now() - plexStoppedAt > 5 * 60_000;
      const duration = 82 * 60_000;
      return json(res, { MediaContainer: { size: on ? 1 : 0, Metadata: on ? [{ sessionKey: '1', ratingKey: 'm20529', type: 'movie', title: 'Sita Sings the Blues', duration, viewOffset: (Date.now() - PLEX_STARTED) % duration,
        Session: { id: 'preview-stream' }, User: { id: '9002', title: 'sam' }, Player: { state: 'playing', title: 'Living Room', product: 'Plex for Apple TV', platform: 'tvOS', local: true } }] : [] } });
    }
    if (url.pathname === '/plex/status/sessions/terminate') { plexStoppedAt = Date.now(); return res.writeHead(200).end(); }
    // Ratings, remembered so reading them back gives what MUSE sent.
    if (url.pathname === '/plex/:/rate') {
      const r = Number(qs.get('rating'));
      if (r < 0) plexRatings.delete(qs.get('key')!); else plexRatings.set(qs.get('key')!, r);
      return res.writeHead(200).end();
    }
    // Collections (lists kept on Plex): made, listed, added to; everything else about them just says yes.
    if (url.pathname === '/plex/library/collections' && req.method === 'POST') {
      const key = `coll${plexCollections.size + 1}`;
      plexCollections.set(key, url.searchParams.get('uri')!.split('/library/metadata/')[1]!.split(','));
      return json(res, { MediaContainer: { Metadata: [{ ratingKey: key }] } });
    }
    const coll = url.pathname.match(/^\/plex\/library\/collections\/(\w+)\/children$/);
    if (coll) return plexCollections.has(coll[1]!) ? json(res, { MediaContainer: { Metadata: plexCollections.get(coll[1]!)!.map((ratingKey) => ({ ratingKey })) } }) : res.writeHead(404).end();
    if (url.pathname.startsWith('/plex/')) return json(res, { MediaContainer: url.pathname === '/plex/identity' ? { machineIdentifier: 'preview', version: '1.0' } : { size: 0 } });
    if (url.pathname.startsWith('/plextv/')) return plexTv(url.pathname.slice('/plextv'.length), req.method ?? 'GET', Buffer.concat(chunks).toString(), res, String(req.headers['x-plex-token'] ?? ''), qs);
    if (url.pathname.startsWith('/qbt/api/v2/')) return await qbt(url.pathname.slice('/qbt/api/v2/'.length), req, Buffer.concat(chunks), res);
    res.writeHead(404).end();
  } catch (e) {
    res.writeHead(500).end((e as Error).message);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Preview indexer and download clients on http://127.0.0.1:${PORT}`));
