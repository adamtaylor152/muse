import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { checkQueue, formatName, refreshHook, searchWork } from '../src/acquire.ts';
import { setConfig } from '../src/config.ts';
import { buildApp } from '../src/app.ts';
import { runOne } from '../src/jobs.ts';
import { listLibrary } from '../src/library.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('acquire'));
  dir = await mkdtemp(join(tmpdir(), 'muse-acq-'));
});
after(async () => {
  if (!url) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});

test('naming formats pad, drop empty parts and strip unsafe characters', () => {
  assert.equal(formatName('{title} ({year}) [{quality}]', { title: 'Mission: Impossible', year: 1996, quality: '1080p WEB-DL' }), 'Mission Impossible (1996) [1080p WEB-DL]');
  assert.equal(formatName('{title} - S{season:00}E{episode:00} - {episodeTitle} [{quality}]', { title: 'Show', season: 1, episode: 5, quality: '' }), 'Show - S01E05');
});

const HASH_GOOD = 'a'.repeat(40);
const HASH_BAD = 'b'.repeat(40);
const item = (title: string, hash: string, size: number, seeders: number) =>
  `<item><title>${title}</title><guid>${hash}</guid><link>magnet:?xt=urn:btih:${hash}</link><size>${size}</size><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>
   <torznab:attr name="seeders" value="${seeders}"/><torznab:attr name="infohash" value="${hash}"/><category>2000</category></item>`;

test('search → decide → grab → download completes → hardlinked import → media server refresh; failures retry another release', { skip }, async () => {
  const downloads = join(dir, 'downloads');
  const movies = join(dir, 'movies');
  await mkdir(movies, { recursive: true });
  const done = join(downloads, 'Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP');
  await mkdir(done, { recursive: true });
  await writeFile(join(done, 'Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP.mkv'), Buffer.alloc(2048));
  await writeFile(join(done, 'Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP.en.srt'), 'subs');

  let torrents: { hash: string; name: string; state: string; progress: number }[] = [];
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === 'indexer') {
      if (u.searchParams.get('t') === 'caps') return new Response(`<caps><searching><movie-search available="yes" supportedParams="q,imdbid,tmdbid"/><tv-search available="yes" supportedParams="q,season,ep"/></searching><categories/></caps>`);
      return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
        ${item('Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP', HASH_GOOD, 4e9, 50)}
        ${item('Fight.Club.1999.720p.HDTV.x264-LOW', HASH_BAD, 1e9, 500)}
        ${item('Fight.Club.1999.CAM.x264-NOPE', 'c'.repeat(40), 7e8, 900)}
        ${item('Fight.Club.2.2026.1080p.WEB-DL-GRP', 'd'.repeat(40), 4e9, 9)}
      </channel></rss>`);
    }
    if (u.host === 'qbit') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.0');
      if (u.pathname.endsWith('/torrents/add')) {
        const form = await req.formData();
        const hash = String(form.get('urls')).match(/btih:(\w+)/)![1]!;
        torrents.push({ hash, name: hash === HASH_GOOD ? 'Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP' : 'other', state: 'downloading', progress: 0.3 });
        return new Response('Ok.');
      }
      if (u.pathname.endsWith('/torrents/info')) return Response.json(torrents.map((t) => ({ hash: t.hash, name: t.name, size: 4e9, completed: t.progress * 4e9, progress: t.progress, eta: 60, state: t.state, save_path: downloads, category: 'muse', ratio: 0 })));
      if (u.pathname.endsWith('/torrents/delete')) return new Response('');
    }
    return new Response('not found', { status: 404 });
  };

  const app = buildApp({ db, fetch: fake });
  assert.equal((await app.inject({ method: 'POST', url: '/api/indexers', payload: { name: 'Indexer', implementation: 'torznab', settings: { url: 'http://indexer/api', apiKey: 'k' } } })).statusCode, 201);
  assert.equal((await app.inject({ method: 'POST', url: '/api/download-clients', payload: { name: 'qBit', implementation: 'qbittorrent', settings: { url: 'http://qbit', username: 'u', password: 'p' } } })).statusCode, 201);
  const bad = await app.inject({ method: 'POST', url: '/api/download-clients', payload: { name: 'Nope', implementation: 'qbittorrent', settings: { url: 'http://unreachable.invalid' } } });
  assert.equal(bad.statusCode, 400, 'connection test runs before saving');
  assert.ok(!JSON.stringify((await app.inject({ method: 'GET', url: '/api/download-clients' })).json()).includes('"p"'), 'password never returned');

  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [movies]);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Fight Club', 1999, now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '550', $1), ('imdb', 'movie', 'tt0137523', $1)`, [w.id]);

  // Interactive search explains every release in plain words.
  const releases = (await app.inject({ method: 'GET', url: `/api/works/${w.id}/releases` })).json();
  assert.equal(releases.length, 3, 'the sequel is filtered out as a different title');
  assert.equal(releases[0].release.title, 'Fight.Club.1999.1080p.WEB-DL.DDP5.1.H.264-GRP');
  assert.deepEqual([releases[0].facts.resolution, releases[0].facts.source, releases[0].facts.codec, releases[0].facts.audio], ['1080p', 'webdl', 'h264', ['ddp', '5.1']]);
  assert.ok(releases.find((r: { release: { title: string }; accepted: boolean; rejections: string[] }) => r.release.title.includes('CAM') && !r.accepted && r.rejections.length));

  await searchWork(db, w.id, fake);
  const { rows: [g] } = await db.query(`select id, status, client_item_id from grab`);
  assert.equal(g.client_item_id, HASH_GOOD);

  await checkQueue(db, fake);
  assert.equal((await db.query(`select status from grab`)).rows[0].status, 'downloading');
  const queue = (await app.inject({ method: 'GET', url: '/api/queue' })).json();
  assert.equal(queue[0].progress, 0.3);

  const refreshed: string[][] = [];
  refreshHook.refresh = async (_db, paths) => void refreshed.push(paths);
  torrents[0]!.state = 'uploading';
  torrents[0]!.progress = 1;
  await checkQueue(db, fake);
  while (await runOne(db, coreHandlers(db, undefined, fake)));

  const libraryFolder = join(movies, 'Fight Club (1999)');
  const names = (await readdir(libraryFolder)).sort();
  assert.deepEqual(names, ['Fight Club (1999) [1080p WEB-DL].en.srt', 'Fight Club (1999) [1080p WEB-DL].mkv']);
  assert.equal((await stat(join(libraryFolder, names[1]!))).nlink, 2, 'hardlinked, not copied');
  assert.equal((await listLibrary(db))[0]?.status, 'available');
  assert.deepEqual(refreshed, [[libraryFolder]]);
  const kinds = (await db.query(`select kind from activity order by id`)).rows.map((r) => r.kind);
  assert.deepEqual(kinds.filter((k) => ['search', 'grabbed', 'imported'].includes(k)), ['search', 'grabbed', 'imported']);

  // A failed download is blocklisted and MUSE grabs the next acceptable release.
  await db.query(`delete from file`);
  torrents = [];
  await searchWork(db, w.id, fake);
  torrents[0]!.state = 'error';
  await checkQueue(db, fake);
  assert.equal((await db.query(`select count(*)::int as n from blocklist`)).rows[0].n, 1);
  while (await runOne(db, coreHandlers(db, undefined, fake)));
  const grabs = (await db.query(`select release->>'title' as t, status from grab order by grabbed_at`)).rows;
  assert.equal(grabs.at(-1).t, 'Fight.Club.1999.720p.HDTV.x264-LOW', 'retried with the alternative');
  await app.close();
});

test('an extra version (4K next to 1080p) is searched, grabbed and tracked on its own', { skip }, async () => {
  await db.query(`delete from grab; delete from blocklist; delete from file; delete from work; delete from download_client; delete from indexer`);
  let added: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === 'indexer') {
      if (u.searchParams.get('t') === 'caps') return new Response(`<caps><searching><movie-search available="yes" supportedParams="q,imdbid,tmdbid"/></searching><categories/></caps>`);
      return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
        ${item('Heat.1995.1080p.WEB-DL.DDP5.1.H.264-GRP', 'e'.repeat(40), 6e9, 50)}
        ${item('Heat.1995.2160p.WEB-DL.DV.DDP5.1.H.265-GRP', 'f'.repeat(40), 20e9, 50)}
      </channel></rss>`);
    }
    if (u.host === 'qbit') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.0');
      if (u.pathname.endsWith('/torrents/add')) { added.push(String((await req.formData()).get('urls'))); return new Response('Ok.'); }
      if (u.pathname.endsWith('/torrents/info')) return Response.json([]);
    }
    return new Response('not found', { status: 404 });
  };
  const app = buildApp({ db, fetch: fake });
  await app.inject({ method: 'POST', url: '/api/indexers', payload: { name: 'Indexer', implementation: 'torznab', settings: { url: 'http://indexer/api', apiKey: 'k' } } });
  await app.inject({ method: 'POST', url: '/api/download-clients', payload: { name: 'qBit', implementation: 'qbittorrent', settings: { url: 'http://qbit', username: 'u', password: 'p' } } });
  const { preset } = await import('@muse/quality');
  const uhd = { ...preset('best4kHdr'), delay: undefined };
  const { rows: [t] } = await db.query(`insert into quality_target (name, config) values ('UHD test', $1) returning id`, [uhd]);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Heat', 1995, now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '949', $1)`, [w.id]);
  await db.query(`insert into file (work_id, path, size, release_title, facts, imported_at) values ($1, '/m/Heat (1995) [1080p WEB-DL].mkv', 6e9, 'Heat.1995.1080p.WEB-DL.DDP5.1.H.264-GRP', $2, now())`,
    [w.id, (await import('@muse/parser')).parse('Heat.1995.1080p.WEB-DL.DDP5.1.H.264-GRP')]);

  assert.equal((await app.inject({ method: 'PATCH', url: `/api/works/${w.id}`, payload: { versions: ['00000000-0000-0000-0000-000000000000'] } })).statusCode, 400);
  const res = await app.inject({ method: 'PATCH', url: `/api/works/${w.id}`, payload: { versions: [t.id] } });
  assert.deepEqual(res.json().versions, [t.id]);

  await searchWork(db, w.id, fake);
  const grabs = (await db.query(`select release->>'title' as title, release->>'version' as version from grab`)).rows;
  assert.deepEqual(grabs, [{ title: 'Heat.1995.2160p.WEB-DL.DV.DDP5.1.H.265-GRP', version: t.id }], 'only the 4K copy is missing');
  added = [];
  await searchWork(db, w.id, fake);
  assert.equal(added.length, 0, 'an active grab for the version isn’t repeated');
  await app.close();
});

test('interactive search supports unadded movies & TV shows, season/episode scopes, and grabbing rejected releases', { skip }, async () => {
  await db.query(`delete from grab; delete from blocklist; delete from file; delete from unit; delete from external_id; delete from work; delete from download_client; delete from indexer`);
  const grabbedMagnets: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === 'indexer') {
      if (u.searchParams.get('t') === 'caps') {
        return new Response(`<caps><searching><movie-search available="yes" supportedParams="q,imdbid,tmdbid"/><tv-search available="yes" supportedParams="q,tvdbid,imdbid,season,ep"/><music-search available="yes" supportedParams="q,artist,album"/></searching><categories/></caps>`);
      }
      if (u.searchParams.get('t') === 'music') {
        return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
          ${item('Radiohead - In Rainbows (2007) [FLAC]', '6'.repeat(40), 4e8, 30)}
          ${item('Radiohead - Weird Fishes (2007) [FLAC]', '7'.repeat(40), 4e7, 15)}
        </channel></rss>`);
      }
      if (u.searchParams.get('t') === 'movie') {
        return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
          ${item('Dune.Part.Two.2024.1080p.WEB-DL.DDP5.1.H.265-GRP', '1'.repeat(40), 7e9, 45)}
          ${item('Dune.Part.Two.2024.CAM.x264-BAD', '2'.repeat(40), 1e9, 10)}
        </channel></rss>`);
      }
      return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
        ${item('Severance.S01.1080p.WEB-DL.DDP5.1.H.265-GRP', '3'.repeat(40), 20e9, 60)}
        ${item('Severance.S01E03.1080p.WEB-DL.DDP5.1.H.265-GRP', '4'.repeat(40), 2e9, 25)}
        ${item('Severance.S01E03.480p.HDTV.x264-TINY', '5'.repeat(40), 3e8, 3)}
      </channel></rss>`);
    }
    if (u.host === 'qbit') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.0');
      if (u.pathname.endsWith('/torrents/add')) { grabbedMagnets.push(String((await req.formData()).get('urls'))); return new Response('Ok.'); }
      if (u.pathname.endsWith('/torrents/info')) return Response.json([]);
    }
    return new Response('not found', { status: 404 });
  };

  const app = buildApp({ db, fetch: fake });
  await app.inject({ method: 'POST', url: '/api/indexers', payload: { name: 'Prowlarr Tracker', implementation: 'torznab', settings: { url: 'http://indexer/api', apiKey: 'k' } } });
  await app.inject({ method: 'POST', url: '/api/download-clients', payload: { name: 'qBit', implementation: 'qbittorrent', settings: { url: 'http://qbit', username: 'u', password: 'p' } } });

  // 1. Preview interactive search for an unadded movie returns both accepted and rejected releases without inserting into work.
  const previewMovie = await app.inject({ method: 'GET', url: '/api/releases/search?type=movie&tmdbId=693134&title=Dune+Part+Two&year=2024' });
  assert.equal(previewMovie.statusCode, 200);
  const movieDecisions = previewMovie.json();
  assert.equal(movieDecisions.length, 2);
  assert.equal(movieDecisions.some((d: { accepted: boolean }) => d.accepted), true);
  assert.equal(movieDecisions.some((d: { accepted: boolean; rejections: string[] }) => !d.accepted && d.rejections.length > 0), true);
  assert.equal((await db.query(`select count(*)::int as n from work`)).rows[0].n, 0, 'preview search does not mutate library');

  // 2. Preview interactive search for an unadded TV season returns both season packs and single episodes in that season,
  // and handles cached api_cache payloads with empty release_date strings safely.
  await db.query(
    `insert into api_cache (key, body) values ('title:/tv/95396?language=en-US', $1::jsonb) on conflict (key) do update set body = excluded.body`,
    [JSON.stringify({ name: 'Severance', release_date: '', first_air_date: '2022-02-18', episode_run_time: [55], muse: { ids: { tvdb: 371980, imdb: 'tt11280740' } } })],
  );
  const previewSeason = await app.inject({ method: 'GET', url: '/api/releases/search?type=tv&tmdbId=95396&title=Severance&season=1' });
  assert.equal(previewSeason.statusCode, 200);
  const seasonTitles = previewSeason.json().map((d: { release: { title: string } }) => d.release.title);
  assert.ok(seasonTitles.includes('Severance.S01.1080p.WEB-DL.DDP5.1.H.265-GRP'));
  assert.ok(seasonTitles.includes('Severance.S01E03.1080p.WEB-DL.DDP5.1.H.265-GRP'));

  // 2b. Preview interactive search for unadded music album and track works without mutating the library.
  const previewAlbum = await app.inject({ method: 'GET', url: '/api/releases/search?type=album&mbid=22222222-2222-2222-2222-222222222222&title=In+Rainbows&artist=Radiohead&year=2007' });
  assert.equal(previewAlbum.statusCode, 200);
  assert.ok(previewAlbum.json().some((d: { release: { title: string }; accepted: boolean }) => d.release.title.includes('In Rainbows') && d.accepted));
  const previewTrack = await app.inject({ method: 'GET', url: '/api/releases/search?type=track&mbid=33333333-3333-3333-3333-333333333333&title=Weird+Fishes&artist=Radiohead&year=2007' });
  assert.equal(previewTrack.statusCode, 200);
  assert.ok(previewTrack.json().some((d: { release: { title: string }; accepted: boolean }) => d.release.title.includes('Weird Fishes') && d.accepted));
  assert.equal((await db.query(`select count(*)::int as n from work`)).rows[0].n, 0, 'music preview search does not mutate library');

  // 3. In-library TV show: scope=all returns all releases, season=1 returns packs + singles, episode=3 filters to E03 + S01 pack,
  // and grabbing a rejected (non-matching) release succeeds cleanly as an explicit override.
  const { rows: [show] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('series', 'Severance', 2022, now(), true) returning id`);
  const { rows: [s1] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering, title, monitored) values ($1, 'season', '{"aired":{"season":1}}', 'Season 1', true) returning id`, [show!.id]);
  const { rows: [e3] } = await db.query<{ id: string }>(`insert into unit (work_id, parent_id, kind, numbering, title, monitored) values ($1, $2, 'episode', '{"aired":{"season":1,"episode":3}}', 'In Perpetuity', true) returning id`, [show!.id, s1!.id]);

  const epRes = await app.inject({ method: 'GET', url: `/api/works/${show!.id}/releases?season=1&episode=3` });
  assert.equal(epRes.statusCode, 200);
  const rejectedEp = epRes.json().find((d: { release: { title: string }; accepted: boolean }) => d.release.title.includes('480p.HDTV') && !d.accepted);
  assert.ok(rejectedEp, 'rejected 480p episode release is included for Download anyway');

  const grabOverride = await app.inject({
    method: 'POST',
    url: `/api/works/${show!.id}/grab`,
    payload: { release: rejectedEp.release, verdict: rejectedEp.verdict, unitIds: [e3!.id] },
  });
  assert.equal(grabOverride.statusCode, 201);
  assert.equal(grabbedMagnets.length, 1);

  await app.close();
});

test('the real size is held to the limit: read from the .torrent before sending, and from the client after', { skip }, async () => {
  await db.query(`delete from grab; delete from blocklist; delete from file; delete from work; delete from indexer; delete from download_client`);
  await setConfig(db, 'indexing', { maximumSizeMb: 2000 });
  const bstr = (s: string) => `${s.length}:${s}`;
  const torrentOf = (name: string, bytes: number) => Buffer.from(`d4:infod6:lengthi${bytes}e4:name${bstr(name)}12:piece lengthi16384e6:pieces${bstr('x'.repeat(20))}ee`, 'latin1');
  const files: Record<string, Buffer> = {
    'big.torrent': torrentOf('Heat.1995.1080p.WEB-DL.DDP5.1.H.264-LIAR', 11e9),
    'ok.torrent': torrentOf('Heat.1995.720p.WEB-DL.DDP5.1.H.264-OK', 1e9),
  };
  const linkItem = (title: string, file: string, claimed: number, seeders: number) =>
    `<item><title>${title}</title><guid>${file}</guid><link>http://indexer/dl/${file}</link><size>${claimed}</size><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>
     <torznab:attr name="seeders" value="${seeders}"/><category>2000</category></item>`;
  let feed = `${linkItem('Heat.1995.1080p.WEB-DL.DDP5.1.H.264-LIAR', 'big.torrent', 1.5e9, 90)}${linkItem('Heat.1995.720p.WEB-DL.DDP5.1.H.264-OK', 'ok.torrent', 1e9, 10)}`;
  const added: string[] = [];
  let reportedSize = 1e9;
  const fake: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === 'indexer') {
      if (u.pathname.startsWith('/dl/')) return new Response(new Uint8Array(files[u.pathname.slice(4)]!), { headers: { 'content-type': 'application/x-bittorrent' } });
      if (u.searchParams.get('t') === 'caps') return new Response(`<caps><searching><movie-search available="yes" supportedParams="q"/></searching><categories/></caps>`);
      return new Response(`<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>${feed}</channel></rss>`);
    }
    if (u.host === 'qbit') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
      if (u.pathname.endsWith('/app/version')) return new Response('v5.0.0');
      if (u.pathname.endsWith('/torrents/add')) {
        const form = await req.formData();
        added.push(form.get('torrents') ? 'file' : String(form.get('urls')));
        return new Response('Ok.');
      }
      if (u.pathname.endsWith('/torrents/info')) {
        const { rows } = await db.query<{ client_item_id: string }>(`select client_item_id from grab where status in ('grabbed', 'downloading')`);
        return Response.json(rows.map((r) => ({ hash: r.client_item_id, name: 'Heat', size: reportedSize, completed: 1e8, progress: 0.01, eta: 600, state: 'downloading', save_path: '/downloads', category: 'muse', ratio: 0 })));
      }
      if (u.pathname.endsWith('/torrents/delete')) return new Response('');
    }
    return new Response('not found', { status: 404 });
  };
  const app = buildApp({ db, fetch: fake });
  assert.equal((await app.inject({ method: 'POST', url: '/api/indexers', payload: { name: 'Indexer', implementation: 'torznab', settings: { url: 'http://indexer/api', apiKey: 'k' } } })).statusCode, 201);
  assert.equal((await app.inject({ method: 'POST', url: '/api/download-clients', payload: { name: 'qBit', implementation: 'qbittorrent', settings: { url: 'http://qbit', username: 'u', password: 'p' } } })).statusCode, 201);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Heat', 1995, now(), true) returning id`);

  // Before sending: the indexer said 1.5 GB, the .torrent says 11 GB, so it's blocklisted and the next release goes instead.
  await searchWork(db, w.id, fake);
  const block = (await db.query(`select title, reason_code, reason from blocklist`)).rows;
  assert.deepEqual(block.map((b) => [b.title, b.reason_code]), [['Heat.1995.1080p.WEB-DL.DDP5.1.H.264-LIAR', 'too-large']]);
  assert.match(block[0].reason, /Really 11\.0 GB, over your 2\.0 GB limit \(the indexer said 1\.5 GB\)/);
  assert.deepEqual(added, ['file'], 'only the release that fits reached the client');
  assert.equal((await db.query(`select release->>'title' as t from grab`)).rows[0].t, 'Heat.1995.720p.WEB-DL.DDP5.1.H.264-OK');

  // After sending (a magnet, or a .torrent we couldn't read): once the client reports 11 GB, the grab fails and is removed.
  reportedSize = 11e9;
  await checkQueue(db, fake);
  const g = (await db.query(`select status, error from grab`)).rows[0];
  assert.equal(g.status, 'failed');
  assert.match(g.error, /Really 11\.0 GB, over your 2\.0 GB limit/);
  await setConfig(db, 'indexing', { maximumSizeMb: 0 });
  await app.close();
});

