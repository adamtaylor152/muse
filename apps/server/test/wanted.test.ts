// Getting a library complete: upgrades for TV, one season search for many episodes, judging feed releases on their own,
// the movie release-date gate, folder names between MUSE and download clients, the Wanted page, bulk searches you can
// stop, the blocklist, and importing files from any folder.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { parse } from '@muse/parser';
import type pg from 'pg';
import { availableFrom, considerRelease, guessMapping, importDownload, mapPath, searchWork } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { forgetWanted } from '../src/routes-wanted.ts';
import { runOne } from '../src/jobs.ts';
import { coreHandlers } from '../src/worker.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('wanted'));
  dir = await mkdtemp(join(tmpdir(), 'muse-wanted-'));
});
after(async () => {
  if (!url) return;
  await drop();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  if (!url) return;
  await db.query(`delete from job; delete from grab; delete from blocklist; delete from file; delete from unit; delete from work; delete from indexer; delete from download_client; delete from root_folder; delete from attention; delete from setting; delete from external_id; delete from source_record`);
});

const item = (title: string, hash: string, size = 1.5e9, extra = '') =>
  `<item><title>${title}</title><guid>${hash}</guid><link>magnet:?xt=urn:btih:${hash}</link><size>${size}</size><pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>
   <torznab:attr name="seeders" value="20"/><torznab:attr name="infohash" value="${hash}"/>${extra}<category>5000</category></item>`;
const feed = (...items: string[]) => `<rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>${items.join('')}</channel></rss>`;

/** A fake indexer + qBittorrent; `searches` records each search's params, `added` each grabbed magnet's hash. */
function fakes(results: (u: URL) => string) {
  const searches: URLSearchParams[] = [];
  const added: string[] = [];
  const f: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.host === 'indexer') {
      if (u.searchParams.get('t') === 'caps') return new Response(`<caps><searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q,imdbid"/><tv-search available="yes" supportedParams="q,season,ep"/></searching><categories/></caps>`);
      searches.push(u.searchParams);
      return new Response(results(u));
    }
    if (u.host === 'qbit') {
      if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
      if (u.pathname.endsWith('/torrents/add')) { added.push(String((await req.formData()).get('urls')).match(/btih:(\w+)/)![1]!); return new Response('Ok.'); }
      if (u.pathname.endsWith('/torrents/info')) return Response.json([]);
    }
    return new Response('not found', { status: 404 });
  };
  return { f, searches, added };
}

async function integrations() {
  await db.query(`insert into indexer (name, implementation, settings) values ('Indexer', 'torznab', '{"url": "http://indexer/api", "apiKey": "k"}')`);
  await db.query(`insert into download_client (name, implementation, settings, category) values ('qBit', 'qbittorrent', '{"url": "http://qbit"}', 'muse')`);
}

async function show(title: string, episodes: number, opts: { seasons?: number } = {}) {
  const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('series', $1, 2020, now(), true) returning id`, [title]);
  const units: Record<string, string> = {};
  for (let s = 1; s <= (opts.seasons ?? 1); s++) {
    for (let e = 1; e <= episodes; e++) {
      const { rows: [u] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering, air_date, monitored) values ($1, 'episode', $2, '2021-01-01', true) returning id`, [w!.id, { aired: { season: s, episode: e } }]);
      units[`${s}:${e}`] = u!.id;
    }
  }
  return { id: w!.id, units };
}

const haveFile = (workId: string, unitId: string, release: string, daysAgo = 0) =>
  db.query(`insert into file (work_id, unit_ids, path, size, release_title, facts, imported_at) values ($1, $2, $3, 1e9, $4, $5, now() - make_interval(days => $6))`,
    [workId, [unitId], `/tv/${release}.mkv`, release, parse(release), daysAgo]);

test('a TV episode below the upgrade goal is searched again and upgraded; one at the goal, or past the upgrade window, is left alone', { skip }, async () => {
  await integrations();
  const s = await show('Harbour', 3);
  await haveFile(s.id, s.units['1:1']!, 'Harbour.S01E01.720p.HDTV.x264-LOW');
  await haveFile(s.id, s.units['1:2']!, 'Harbour.S01E02.1080p.WEB-DL.DDP5.1.H.264-GRP');
  await haveFile(s.id, s.units['1:3']!, 'Harbour.S01E03.720p.HDTV.x264-LOW', 45); // past the target's 30-day upgrade window
  const { f, added } = fakes((u) => feed(
    item(`Harbour.S01E0${u.searchParams.get('ep')}.1080p.WEB-DL.DDP5.1.H.264-GRP`, String(u.searchParams.get('ep')).repeat(40)),
  ));
  await searchWork(db, s.id, f);
  assert.deepEqual(added, ['1'.repeat(40)], 'only the 720p episode inside its upgrade window is replaced');
});

test('three or more episodes of a season are found with one season search, each grabbed on its own', { skip }, async () => {
  await integrations();
  const s = await show('Lantern', 8);
  for (const e of [1, 2, 3, 4]) await haveFile(s.id, s.units[`1:${e}`]!, `Lantern.S01E0${e}.1080p.WEB-DL.DDP5.1.H.264-GRP`);
  const { f, searches, added } = fakes(() => feed(...[5, 6, 7, 8].map((e) => item(`Lantern.S01E0${e}.1080p.WEB-DL.DDP5.1.H.264-GRP`, String(e).repeat(40)))));
  await searchWork(db, s.id, f);
  assert.equal(searches.length, 1, 'one indexer request for four missing episodes');
  assert.equal(searches[0]!.get('season'), '1');
  assert.equal(searches[0]!.get('ep'), null);
  assert.deepEqual(added.sort(), ['5', '6', '7', '8'].map((e) => e.repeat(40)));
  assert.equal((await db.query(`select count(*)::int as n from grab where cardinality(unit_ids) = 1`)).rows[0].n, 4);
});

test('a season pack found for several missing episodes is sent once, for all of them', { skip }, async () => {
  await integrations();
  const s = await show('Lantern', 8);
  for (const e of [1, 2, 3, 4]) await haveFile(s.id, s.units[`1:${e}`]!, `Lantern.S01E0${e}.1080p.WEB-DL.DDP5.1.H.264-GRP`);
  const { f, added } = fakes(() => feed(item('Lantern.S01.1080p.WEB-DL.DDP5.1.H.264-GRP', 'a'.repeat(40))));
  await searchWork(db, s.id, f);
  assert.deepEqual(added, ['a'.repeat(40)], 'one download, not one per episode');
  assert.equal((await db.query(`select cardinality(unit_ids)::int as n from grab`)).rows[0].n, 8, 'it covers the whole season');
});

test('a release on a feed is judged on its own (by any of the title’s names) and grabbed without searching every indexer', { skip }, async () => {
  await integrations();
  const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'The Lives of Others', 2006, now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '582', $1)`, [w!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '582', $1)`,
    [{ id: 582, title: 'The Lives of Others', original_title: 'Das Leben der Anderen', status: 'Released', release_date: '2006-03-23', alternative_titles: { titles: [{ title: 'La vie des autres' }] } }]);
  const { f, searches, added } = fakes(() => feed());
  const r = { guid: 'x', title: 'Das.Leben.der.Anderen.2006.1080p.BluRay.x264-GRP', downloadUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}`, protocol: 'torrent' as const, categories: [2000], indexer: 'Indexer', seeders: 30, sizeBytes: 9e9, publishedAt: new Date('2024-01-01') };
  assert.equal(await considerRelease(db, w!.id, r, f), true);
  assert.deepEqual(added, ['a'.repeat(40)]);
  assert.equal(searches.length, 0, 'no search was needed');
  assert.equal(await considerRelease(db, w!.id, { ...r, guid: 'y', title: 'Das.Leben.der.Anderen.2006.720p.HDTV.x264-LOW' }, f), false, 'already grabbing: not again');

  // The feed job ties a release to its title through the original title, too.
  await db.query(`delete from grab`);
  const rss = fakes(() => feed(item('Das.Leben.der.Anderen.2006.1080p.BluRay.x264-GRP', 'b'.repeat(40), 9e9)));
  await coreHandlers(db, undefined, rss.f)['rss-sync']!({});
  assert.deepEqual(rss.added, ['b'.repeat(40)]);
  assert.ok(rss.searches.every((p) => p.get('q') === null), 'only the feed was read');
});

test('movies are only searched once they’re out on disc or streaming (less the days early), unless you choose otherwise', () => {
  const day = 86_400_000;
  const dates = (types: [number, number][]) => ({ release_dates: { results: [{ release_dates: types.map(([type, d]) => ({ type, release_date: new Date(Date.now() + d * day).toISOString() })) }] } });
  const cinemaNow = dates([[3, 0]]);
  assert.ok(availableFrom(cinemaNow, 'released', 14)!.getTime() > Date.now() + 60 * day, 'no digital date: 90 days after cinemas');
  assert.ok(availableFrom(cinemaNow, 'inCinemas', 0)!.getTime() <= Date.now());
  assert.ok(availableFrom(dates([[3, -60], [4, 10]]), 'released', 14)!.getTime() <= Date.now(), 'streaming in 10 days, looking from 14 days early');
  assert.ok(availableFrom(dates([[3, -60], [4, 30]]), 'released', 14)!.getTime() > Date.now());
  assert.equal(availableFrom({}, 'released', 14), undefined, 'nothing known: not out');
  assert.equal(availableFrom({ status: 'Released' }, 'released', 14)!.getTime(), 0);
  assert.equal(availableFrom({}, 'announced', 0)!.getTime(), 0);
});

test('an unreleased movie isn’t searched for', { skip }, async () => {
  await integrations();
  const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Soon', 2027, now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '9001', $1)`, [w!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '9001', $1)`, [{ id: 9001, title: 'Soon', status: 'Post Production', release_date: '2027-06-01' }]);
  const { f, searches } = fakes(() => feed());
  await searchWork(db, w!.id, f);
  assert.equal(searches.length, 0);
  assert.ok((await db.query(`select last_search_at from work where id = $1`, [w!.id])).rows[0].last_search_at, 'counted as searched, so the background search moves on');
});

test('folder names: the client’s path maps to MUSE’s; a download MUSE can’t see is found, offered as a fix, and imported once saved', { skip }, async () => {
  assert.equal(mapPath([{ id: '1', clientId: null, remote: '/downloads', local: '/mnt/data/dl' }], 'c', '/downloads/complete/X'), '/mnt/data/dl/complete/X');
  assert.equal(mapPath([{ id: '1', clientId: 'other', remote: '/downloads', local: '/mnt' }], 'c', '/downloads/X'), '/downloads/X', 'another client’s mapping');
  assert.equal(mapPath([{ id: '1', clientId: null, remote: 'D:\\Downloads\\', local: '/mnt/d' }], 'c', 'D:\\Downloads\\Show\\a.mkv'), '/mnt/d/Show/a.mkv', 'Windows clients');
  assert.equal(mapPath([{ id: '1', clientId: null, remote: '/down', local: '/x' }], 'c', '/downloads/X'), '/downloads/X', 'whole folder names only');

  // The client says /downloads/complete/<name>; MUSE sees it under <dir>/data/downloads.
  const movies = join(dir, 'pm-movies');
  const local = join(dir, 'data', 'downloads');
  const name = 'Heat.1995.1080p.WEB-DL.DDP5.1.H.264-GRP';
  await mkdir(join(local, 'complete', name), { recursive: true });
  await mkdir(movies, { recursive: true });
  await writeFile(join(local, 'complete', name, `${name}.mkv`), Buffer.alloc(1024));
  await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [movies]);
  assert.deepEqual(await guessMapping(db, `/downloads/complete/${name}`, [local]), { remote: '/downloads', local });

  await integrations();
  const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Heat', 1995, now(), true) returning id`);
  const { rows: [c] } = await db.query<{ id: string }>(`select id from download_client`);
  const { rows: [g] } = await db.query<{ id: string }>(`insert into grab (work_id, release, client_id, client_item_id, status) values ($1, $2, $3, 'h', 'importing') returning id`, [w!.id, { title: name, guid: 'g', protocol: 'torrent' }, c!.id]);
  // With the library sitting next to the downloads, importDownload self-heals the path mapping and imports directly!
  await db.query(`update root_folder set path = $1`, [movies]);
  const app = buildApp({ db });
  await importDownload(db, g!.id, `/downloads/complete/${name}`);
  assert.deepEqual((await app.inject({ url: '/api/path-mappings' })).json().map((m: { remote: string }) => m.remote), ['/downloads']);
  assert.equal((await db.query(`select status from grab where id = $1`, [g!.id])).rows[0].status, 'imported');
  assert.deepEqual(await readdir(join(movies, 'Heat (1995)')), ['Heat (1995) [1080p WEB-DL].mkv']);

  // When a download cannot be found on disk at all, Needs attention is raised with a path-mismatch alert.
  const { rows: [gMissing] } = await db.query<{ id: string }>(`insert into grab (work_id, release, client_id, client_item_id, status) values ($1, $2, $3, 'h2', 'importing') returning id`, [w!.id, { title: 'Ghost.2025.1080p-GRP', guid: 'g2', protocol: 'torrent' }, c!.id]);
  await importDownload(db, gMissing!.id, '/unmounted-share/complete/Ghost.2025.1080p-GRP');
  const issue = (await app.inject({ url: '/api/attention' })).json().find((a: { kind: string }) => a.kind === 'path-mismatch');
  assert.ok(issue, 'raised in Needs attention when download cannot be located on disk');
  await app.close();
});

test('Wanted lists what’s missing and what could be better; a bulk search can be watched and stopped', { skip }, async () => {
  const s = await show('Harbour', 3);
  await haveFile(s.id, s.units['1:1']!, 'Harbour.S01E01.720p.HDTV.x264-LOW');
  await haveFile(s.id, s.units['1:2']!, 'Harbour.S01E02.1080p.WEB-DL.DDP5.1.H.264-GRP');
  const { rows: [m] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Arrival', 2016, now(), true) returning id`);
  const { rows: [soon] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Soon', 2027, now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '9001', $1)`, [soon!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '9001', $1)`, [{ id: 9001, title: 'Soon', release_date: '2027-06-01' }]);
  const app = buildApp({ db });

  const missing = (await app.inject({ url: '/api/wanted?tab=missing' })).json();
  assert.deepEqual(missing.rows.map((r: { title: string; labels: string[]; notOutUntil: string | null }) => [r.title, r.labels, Boolean(r.notOutUntil)]),
    [['Soon', [], true], ['Arrival', [], false], ['Harbour', ['S01E03'], false]], 'newest first: release date, date added, latest missing episode');
  assert.deepEqual(missing.rows.map((r: { downloading: number }) => r.downloading), [0, 0, 0]);
  await db.query(`insert into grab (work_id, unit_ids, release, status) values ($1, $2, '{"title": "Harbour.S01.1080p"}', 'downloading')`, [s.id, Object.values(s.units)]);
  const now = (await app.inject({ url: '/api/wanted?tab=missing&type=tv' })).json();
  assert.equal(now.total, 1);
  assert.equal(now.rows[0].downloading, 1, 'the missing episode the season pack holds');
  await db.query(`delete from grab`);
  const better = (await app.inject({ url: '/api/wanted?tab=upgrades' })).json();
  assert.deepEqual(better.rows.map((r: { title: string; labels: string[] }) => [r.title, r.labels]), [['Harbour', ['S01E01: 720p HDTV']]]);

  const started = (await app.inject({ method: 'POST', url: '/api/search/bulk', payload: { tab: 'missing' } })).json();
  assert.equal(started.total, 2, 'everything missing that is out');
  assert.equal(started.left, 2);
  const runAfter = (await db.query(`select extract(epoch from run_after - now())::int as s from job where kind = 'search-work' order by run_after`)).rows.map((r) => r.s);
  assert.ok(runAfter[1] >= 4, 'spaced out, not all at once');
  const stopped = (await app.inject({ method: 'DELETE', url: '/api/search/bulk' })).json();
  assert.equal(stopped.stopped, 2);
  assert.equal(stopped.running, false);
  const picked = (await app.inject({ method: 'POST', url: '/api/search/bulk', payload: { workIds: [m!.id] } })).json();
  assert.equal(picked.total, 1);
  await app.close();
});

test('the blocklist can be read, searched and undone', { skip }, async () => {
  const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Heat', 1995, now(), true) returning id`);
  await db.query(`insert into blocklist (work_id, title, reason) values ($1, 'Heat.1995.CAM-BAD', 'Download failed'), ($1, 'Heat.1995.720p-OK', 'Removed from the queue')`, [w!.id]);
  const app = buildApp({ db });
  const list = (await app.inject({ url: '/api/blocklist' })).json();
  assert.equal(list.total, 2);
  assert.equal((await app.inject({ url: '/api/blocklist?q=cam' })).json().rows[0].release, 'Heat.1995.CAM-BAD');
  const id = list.rows.find((r: { release: string }) => r.release.includes('720p')).id;
  assert.equal((await app.inject({ method: 'POST', url: '/api/blocklist/remove', payload: { ids: [id], search: true } })).json().removed, 1);
  assert.equal((await db.query(`select count(*)::int as n from job where kind = 'search-work'`)).rows[0].n, 1, 'and looks again');
  assert.equal((await app.inject({ method: 'POST', url: '/api/blocklist/remove', payload: { all: true } })).json().removed, 1);
  await app.close();
});

test('import files from a folder: each file gets a proposed title with how sure MUSE is; confirmed files are moved in', { skip }, async () => {
  const src = join(dir, 'incoming');
  const tv = join(dir, 'fi-tv');
  const movies = join(dir, 'fi-movies');
  await mkdir(join(src, 'Harbour.S01.1080p.WEB-DL.DDP5.1.H.264-GRP'), { recursive: true });
  await mkdir(tv, { recursive: true });
  await mkdir(movies, { recursive: true });
  await writeFile(join(src, 'Harbour.S01.1080p.WEB-DL.DDP5.1.H.264-GRP', 'Harbour.S01E01.mkv'), Buffer.alloc(512));
  await writeFile(join(src, 'Harbour.S01.1080p.WEB-DL.DDP5.1.H.264-GRP', 'Harbour.S01E09.mkv'), Buffer.alloc(512));
  await writeFile(join(src, 'Arrival.2016.2160p.BluRay.x265-GRP.mkv'), Buffer.alloc(512));
  await writeFile(join(src, 'Arrival.mkv'), Buffer.alloc(512));
  await writeFile(join(src, 'Unknown.Thing.2001.mkv'), Buffer.alloc(512));
  await writeFile(join(src, 'Home.Video.2016.mkv'), Buffer.alloc(512)); // its folder is called "incoming", like a film below
  await writeFile(join(src, 'sample.mkv'), Buffer.alloc(8));
  await db.query(`insert into root_folder (path, kind) values ($1, 'series'), ($2, 'movie')`, [tv, movies]);
  const s = await show('Harbour', 3);
  await db.query(`insert into work (kind, title, year, added_at, monitored) values ('movie', 'Arrival', 2016, now(), true), ('movie', 'Incoming', 2016, now(), true)`);
  const app = buildApp({ db });

  assert.equal((await app.inject({ method: 'POST', url: '/api/import-files/scan', payload: { path: join(dir, 'nope') } })).statusCode, 400);
  const { files } = (await app.inject({ method: 'POST', url: '/api/import-files/scan', payload: { path: src } })).json();
  const by = (end: string) => files.find((f: { path: string }) => f.path.endsWith(end));
  assert.equal(files.length, 6, 'samples are skipped');
  assert.equal(by('Home.Video.2016.mkv').match, null, 'a file with its own name doesn’t borrow its folder’s');
  assert.equal(by('Arrival.2016.2160p.BluRay.x265-GRP.mkv').confidence, 'high');
  assert.equal(by('/Arrival.mkv').confidence, 'low', 'no year to check');
  assert.equal(by('S01E01.mkv').match.label, 'S01E01');
  assert.equal(by('S01E01.mkv').quality, '1080p WEB-DL', 'quality from the folder name');
  assert.equal(by('S01E01.mkv').confidence, 'high');
  assert.equal(by('S01E09.mkv').confidence, 'low');
  assert.match(by('S01E09.mkv').reason, /S01E09 isn’t in Harbour’s episode list/);
  assert.equal(by('Unknown.Thing.2001.mkv').match, null);

  // You correct the S01E09 file to episode 2 and move both in.
  const r = await app.inject({ method: 'POST', url: '/api/import-files', payload: { mode: 'move', items: [
    { path: by('S01E01.mkv').path, workId: s.id },
    { path: by('S01E09.mkv').path, workId: s.id, season: 1, episodes: [2] },
  ] } });
  assert.equal(r.statusCode, 202);
  while (await runOne(db, coreHandlers(db, undefined)));
  const season = join(tv, 'Harbour (2020)', 'Season 01');
  assert.deepEqual((await readdir(season)).sort(), ['Harbour - S01E01 [1080p WEB-DL].mkv', 'Harbour - S01E02 [1080p WEB-DL].mkv']);
  assert.deepEqual((await readdir(join(src, 'Harbour.S01.1080p.WEB-DL.DDP5.1.H.264-GRP'))), [], 'moved, not copied');
  const mapped = (await db.query(`select count(*)::int as n from file where $1 = any (unit_ids) or $2 = any (unit_ids)`, [s.units['1:1'], s.units['1:2']])).rows[0].n;
  assert.equal(mapped, 2, 'both files belong to their episodes');
  await app.close();
});

test('wanted missing list tolerates movies with empty release_date in source_record', { skip }, async () => {
  forgetWanted();
  const { rows: [m] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at, monitored) values ('movie', 'Undated Film', now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '777777', $1, 'current')`, [m!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '777777', '{"title":"Undated Film","release_date":""}') on conflict (provider, namespace, value) do update set payload = excluded.payload`);
  const app = buildApp({ db });
  const res = await app.inject({ url: '/api/wanted?tab=missing' });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { rows: { workId: string; title: string }[] };
  assert.ok(body.rows.some((i) => i.workId === m!.id && i.title === 'Undated Film'));
  await app.close();
});
