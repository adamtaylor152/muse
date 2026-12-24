import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { emptyRecycleBin, formatName, importDownload, multiEpisode, recycle } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { setConfig } from '../src/config.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'muse-config-'));
  if (url) ({ db, drop } = await testDb('config'));
});
after(async () => {
  if (url) await drop();
  await rm(dir, { recursive: true, force: true });
});

test('colon replacement and multi-episode styles', () => {
  const t = { title: 'Mission: Impossible', year: 1996 };
  assert.equal(formatName('{title} ({year})', t), 'Mission Impossible (1996)');
  assert.equal(formatName('{title} - S{season:00}E{episode:00} - {episodeTitle} [{quality}]', { title: 'Show', season: 1, episode: 2, quality: '1080p' }), 'Show - S01E02 [1080p]', 'no dangling dash before the quality');
  assert.equal(formatName('{title} ({year})', t, 'dash'), 'Mission- Impossible (1996)');
  assert.equal(formatName('{title} ({year})', t, 'spaceDash'), 'Mission - Impossible (1996)');
  assert.equal(formatName('{title} at {time}', { title: 'Mission: Impossible', time: '12:30' }, 'smart'), 'Mission - Impossible at 12-30');
  assert.equal(multiEpisode(1, [1, 2, 3], 'prefixedRange'), 'S01E01-E03');
  assert.equal(multiEpisode(1, [1, 2, 3], 'range'), 'S01E01-03');
  assert.equal(multiEpisode(1, [1, 2, 3], 'repeat'), 'S01E01E02E03');
  assert.equal(multiEpisode(1, [1, 2], 'duplicate'), 'S01E01.S01E02');
  assert.equal(multiEpisode(2, [5], 'range'), 'S02E05');
});

test('settings sections return defaults, accept valid changes and refuse anything else', { skip }, async () => {
  const app = buildApp({ db });
  const get = async () => (await app.inject({ url: '/api/settings/config/media' })).json();
  assert.equal((await get()).values.colonReplacement, 'delete');
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings/config/media', payload });
  assert.equal((await put({ colonReplacement: 'smart', recycleBinDays: 3 })).statusCode, 200);
  assert.deepEqual([(await get()).values.colonReplacement, (await get()).values.recycleBinDays, (await get()).values.renameOnImport], ['smart', 3, true]);
  assert.equal((await put({ colonReplacement: 'sideways' })).statusCode, 400);
  assert.equal((await put({ recycleBinDays: -1 })).statusCode, 400);
  await put({ somethingElse: true });
  assert.ok(!('somethingElse' in (await get()).values), 'unknown keys are dropped, never stored');
  assert.equal((await app.inject({ url: '/api/settings/config/nope' })).statusCode, 400);
  await setConfig(db, 'media', { colonReplacement: 'delete', recycleBinDays: 7 });
  await app.close();
});

test('the recycle bin keeps the library layout, removes emptied folders and empties itself after the set days', { skip }, async () => {
  const root = join(dir, 'tv'), bin = join(dir, 'bin');
  const file = join(root, 'Show (2001)', 'Season 1', 'ep.mkv');
  await mkdir(join(root, 'Show (2001)', 'Season 1'), { recursive: true });
  await writeFile(file, 'x');
  await setConfig(db, 'media', { recycleBinPath: bin, recycleBinDays: 2 });
  const moved = await recycle(db, file, root);
  assert.equal(moved, join(bin, 'Show (2001)', 'Season 1', 'ep.mkv'));
  assert.deepEqual(await readdir(root), [], 'emptied show and season folders are gone');
  assert.equal(await emptyRecycleBin(db), 0, 'just recycled');
  const old = new Date(Date.now() - 3 * 86_400_000);
  await utimes(moved, old, old);
  assert.equal(await emptyRecycleBin(db), 1);
  assert.deepEqual(await readdir(bin), []);
  await setConfig(db, 'media', { recycleBinPath: '', recycleBinDays: 7 });
});

test('import follows the settings: original names when renaming is off, no extra files, and the free-space minimum', { skip }, async () => {
  const movies = join(dir, 'movies'), dl = join(dir, 'dl', 'Quiet.Harbour.2003.1080p.WEB-DL-GRP');
  await mkdir(movies, { recursive: true });
  await mkdir(dl, { recursive: true });
  await writeFile(join(dl, 'Quiet.Harbour.2003.1080p.WEB-DL-GRP.mkv'), Buffer.alloc(1024));
  await writeFile(join(dl, 'Quiet.Harbour.2003.1080p.WEB-DL-GRP.srt'), 'subs');
  const { rows: [r] } = await db.query(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [movies]);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, root_folder_id) values ('movie', 'Quiet Harbour', 2003, now(), $1) returning id`, [r.id]);
  const grab = async () => (await db.query(`insert into grab (work_id, release) values ($1, $2) returning id`, [w.id, { title: 'Quiet.Harbour.2003.1080p.WEB-DL-GRP', protocol: 'torrent' }])).rows[0].id as string;

  await setConfig(db, 'media', { renameOnImport: false, importExtraFiles: false });
  await importDownload(db, await grab(), dl);
  assert.deepEqual(await readdir(join(movies, 'Quiet Harbour (2003)')), ['Quiet.Harbour.2003.1080p.WEB-DL-GRP.mkv']);

  // Hardlink-only off and a cross-device copy: the free-space check refuses an absurd minimum.
  await rm(join(movies, 'Quiet Harbour (2003)'), { recursive: true });
  await db.query(`delete from file`);
  await setConfig(db, 'media', { renameOnImport: true, importExtraFiles: true, minFreeSpaceMb: 10_000_000 });
  const g = await grab();
  await importDownload(db, g, dl);
  const linked = await stat(join(movies, 'Quiet Harbour (2003)', 'Quiet Harbour (2003) [1080p WEB-DL].mkv')).catch(() => undefined);
  if (linked) assert.equal(linked.nlink, 2, 'same drive: hardlinked, so no space needed');
  else assert.match((await db.query(`select error from grab where id = $1`, [g])).rows[0].error, /Not enough space/);
  await setConfig(db, 'media', { minFreeSpaceMb: 100 });
});

test('an episode pack is named in the chosen multi-episode style', { skip }, async () => {
  const tv = join(dir, 'tv2'), dl = join(dir, 'dl2', 'Night.Harbor.S01E01E02.1080p.WEB-DL-GRP');
  await mkdir(dl, { recursive: true });
  await writeFile(join(dl, 'Night.Harbor.S01E01E02.1080p.WEB-DL-GRP.mkv'), 'x');
  const { rows: [r] } = await db.query(`insert into root_folder (path, kind) values ($1, 'series') returning id`, [tv]);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, root_folder_id) values ('series', 'Night Harbor', 2020, now(), $1) returning id`, [r.id]);
  const { rows: [g] } = await db.query(`insert into grab (work_id, release) values ($1, $2) returning id`, [w.id, { title: 'Night.Harbor.S01E01E02.1080p.WEB-DL-GRP', protocol: 'torrent' }]);
  await setConfig(db, 'media', { multiEpisodeStyle: 'repeat' });
  await importDownload(db, g.id, dl);
  assert.deepEqual(await readdir(join(tv, 'Night Harbor (2020)', 'Season 01')), ['Night Harbor - S01E01E02 [1080p WEB-DL].mkv']);
  await setConfig(db, 'media', { multiEpisodeStyle: 'prefixedRange' });
});

test('download handling: with automatic import off a finished download waits for Import; failures can skip the retry', { skip }, async () => {
  const { checkQueue } = await import('../src/acquire.ts');
  const { runOne } = await import('../src/jobs.ts');
  const { coreHandlers } = await import('../src/worker.ts');
  const save = join(dir, 'qdl');
  await mkdir(join(save, 'Paper.Lanterns.2001.1080p.WEB-DL-GRP'), { recursive: true });
  await writeFile(join(save, 'Paper.Lanterns.2001.1080p.WEB-DL-GRP', 'Paper.Lanterns.2001.1080p.WEB-DL-GRP.mkv'), 'x');
  const state: Record<string, string> = { aaa: 'uploading', bbb: 'error' };
  const removed: string[] = [];
  const qbit = (async (input: string, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x' } });
    if (u.pathname.endsWith('/torrents/info')) return Response.json(Object.entries(state).map(([hash, s]) => ({ hash, name: 'Paper.Lanterns.2001.1080p.WEB-DL-GRP', size: 1, completed: 1, progress: 1, state: s, save_path: save, category: 'muse' })));
    if (u.pathname.endsWith('/torrents/delete')) { removed.push(String(new URLSearchParams(String(init?.body)).get('hashes'))); return new Response(''); }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const { rows: [c] } = await db.query(`insert into download_client (name, implementation, settings, category) values ('q', 'qbittorrent', '{"url":"http://qbit"}', 'muse') returning id`);
  const { rows: [r] } = await db.query(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [join(dir, 'm3')]);
  const { rows: [w] } = await db.query(`insert into work (kind, title, year, added_at, root_folder_id) values ('movie', 'Paper Lanterns', 2001, now(), $1) returning id`, [r.id]);
  const grab = async (hash: string) => (await db.query(`insert into grab (work_id, release, client_id, client_item_id) values ($1, $2, $3, $4) returning id`,
    [w.id, { title: 'Paper.Lanterns.2001.1080p.WEB-DL-GRP', protocol: 'torrent', guid: hash }, c.id, hash])).rows[0].id as string;
  const done = await grab('aaa'), failed = await grab('bbb');

  await setConfig(db, 'downloads', { completedHandling: false, redownloadFailed: false, removeFailed: false });
  const app = buildApp({ db, fetch: qbit });
  await checkQueue(db, qbit);
  const status = async (id: string) => (await db.query(`select status from grab where id = $1`, [id])).rows[0].status;
  assert.equal(await status(done), 'downloading', 'finished, but waiting for an import by hand');
  assert.equal(await status(failed), 'failed');
  assert.deepEqual(removed, [], 'failed download left in the client');
  assert.equal((await db.query(`select count(*)::int as n from job where kind = 'search-work' and status = 'queued'`)).rows[0].n, 0, 'no automatic retry');

  assert.equal((await app.inject({ method: 'POST', url: `/api/queue/${done}/import` })).statusCode, 202);
  while (await runOne(db, coreHandlers(db, undefined, qbit)));
  assert.equal(await status(done), 'imported');
  await setConfig(db, 'downloads', { completedHandling: true, redownloadFailed: true, removeFailed: true });
  await app.close();
});

test('per-indexer and per-client options: search kinds, preferred client, priority, paused adds and removal after seeding', { skip }, async () => {
  const { activeIndexers, checkQueue, grab } = await import('../src/acquire.ts');
  const app = buildApp({ db });
  await db.query(`delete from grab`);
  await db.query(`delete from download_client`);
  const { rows: [ix] } = await db.query(`insert into indexer (name, implementation, settings) values ('Tracker', 'torznab', '{"url":"http://ix"}') returning id`);
  const patch = (path: string, options: object) => app.inject({ method: 'PATCH', url: path, payload: { options } });

  assert.equal((await patch(`/api/indexers/${ix.id}`, { enableAutomaticSearch: false, minimumSeeders: 5 })).statusCode, 200);
  assert.equal((await patch(`/api/indexers/${ix.id}`, { minimumSeeders: -1 })).statusCode, 400);
  const listed = (await app.inject({ url: '/api/indexers' })).json().find((r: { id: string }) => r.id === ix.id);
  assert.deepEqual([listed.options.enableAutomaticSearch, listed.options.enableRss, listed.options.minimumSeeders], [false, true, 5], 'saved options merge over the defaults');
  assert.ok(!(await activeIndexers(db, 'automatic')).some((r) => r.id === ix.id), 'left out of automatic searches');
  assert.ok((await activeIndexers(db, 'interactive')).some((r) => r.id === ix.id));
  assert.ok((await activeIndexers(db, 'rss')).some((r) => r.id === ix.id));

  const adds: { host: string; paused: boolean }[] = [];
  const removed: string[] = [];
  let state = 'uploading';
  const hash = 'a'.repeat(40);
  const qbit = (async (input: string, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=x' } });
    if (u.pathname.endsWith('/torrents/add')) { adds.push({ host: u.host, paused: (init?.body as FormData).get('paused') === 'true' }); return new Response('Ok.'); }
    if (u.pathname.endsWith('/torrents/info')) return Response.json([{ hash, name: 'X', size: 1, completed: 1, progress: 1, state, save_path: '/dl', category: 'muse' }]);
    if (u.pathname.endsWith('/torrents/delete')) { removed.push(String(new URLSearchParams(String(init?.body)).get('hashes'))); return new Response(''); }
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const client = async (name: string, host: string) => (await db.query(`insert into download_client (name, implementation, settings, category) values ($1, 'qbittorrent', $2, 'muse') returning id`, [name, { url: `http://${host}` }])).rows[0].id as string;
  const first = await client('First', 'one'), second = await client('Second', 'two');
  const { rows: [w] } = await db.query(`insert into work (kind, title, year) values ('movie', 'Options Test', 2010) returning id`);
  const release = { title: 'Options.Test.2010.1080p.WEB-DL-GRP', protocol: 'torrent' as const, indexer: 'Tracker', guid: 'g', downloadUrl: `magnet:?xt=urn:btih:${hash}` };

  await grab(db, w.id, [], { release: release as never }, qbit);
  assert.equal(adds.at(-1)!.host, 'one', 'equal priority: oldest client first');
  await patch(`/api/download-clients/${second}`, { priority: 1 });
  await patch(`/api/download-clients/${first}`, { priority: 2 });
  await grab(db, w.id, [], { release: release as never }, qbit);
  assert.equal(adds.at(-1)!.host, 'two', 'lower priority number wins');
  await patch(`/api/indexers/${ix.id}`, { downloadClientId: first });
  await patch(`/api/download-clients/${first}`, { addPaused: true, removeCompleted: true });
  const g = await grab(db, w.id, [], { release: release as never }, qbit);
  assert.deepEqual(adds.at(-1), { host: 'one', paused: true }, "the indexer's chosen client, added paused");

  await db.query(`delete from grab where id <> $1`, [g]);
  await db.query(`update grab set status = 'imported' where id = $1`, [g]);
  await checkQueue(db, qbit);
  assert.deepEqual(removed, [], 'still seeding');
  state = 'stoppedUP';
  await checkQueue(db, qbit);
  assert.deepEqual(removed, [hash], 'removed once seeding stopped');

  // Usenet clients default removeCompleted to true in GET /api/download-clients while torrents default to false (MUSE-139).
  const { rows: [sab] } = await db.query<{ id: string }>(
    `insert into download_client (name, implementation, settings, category) values ('SAB', 'sabnzbd', $1, 'muse') returning id`,
    [{ url: 'http://sab:8080', apiKey: 'k' }],
  );
  const clientsList = (await app.inject({ url: '/api/download-clients' })).json() as { id: string; options: { removeCompleted: boolean } }[];
  assert.equal(clientsList.find((c) => c.id === sab!.id)?.options.removeCompleted, true, 'SABnzbd defaults removeCompleted to true');
  assert.equal(clientsList.find((c) => c.id === second)?.options.removeCompleted, false, 'qBittorrent defaults removeCompleted to false');
  await patch(`/api/download-clients/${sab!.id}`, { removeCompleted: false });
  const clientsAfter = (await app.inject({ url: '/api/download-clients' })).json() as { id: string; options: { removeCompleted: boolean } }[];
  assert.equal(clientsAfter.find((c) => c.id === sab!.id)?.options.removeCompleted, false, 'explicit false override is respected');

  await db.query(`delete from grab`);
  await db.query(`delete from download_client`);
  await db.query(`delete from indexer where id = $1`, [ix.id]);
  await app.close();
});
