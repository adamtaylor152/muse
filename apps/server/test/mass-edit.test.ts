import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { refreshHook } from '../src/acquire.ts';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let workDir = '';

before(async () => {
  if (!url) return;
  schema = `test_mass_edit_${process.pid}_${Date.now()}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`create schema "${schema}"`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path="${schema}",public` });
  const client = await db.connect();
  try {
    await migrate(client);
  } finally {
    client.release();
  }
  workDir = await mkdtemp(join(tmpdir(), 'muse-mass-edit-'));
});

after(async () => {
  if (db) {
    await db.end();
    const admin = new pg.Pool({ connectionString: url });
    await admin.query(`drop schema if exists "${schema}" cascade`);
    await admin.end();
  }
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test('Mass Editor: unified edit, sidecar moves, per-item collision handling, notify-servers, rename refresh, filters & remove', { skip }, async () => {
  const app = buildApp({ db });
  const prevRefresh = refreshHook.refresh;
  const refreshedBatches: string[][] = [];
  refreshHook.refresh = async (_d, paths) => {
    refreshedBatches.push([...paths]);
  };

  try {
    // Configure a mock Plex media server so notifiedServers > 0
    await db.query(
      `insert into media_server (kind, name, settings) values ('plex', 'Living Room Plex', '{"url":"http://plex.local:32400","token":"tok"}')`,
    );

    // Create two movie root folders on disk and two quality targets
    const rootA = join(workDir, 'movies-a');
    const rootB = join(workDir, 'movies-b');
    await mkdir(join(rootA, 'Arrival (2016)'), { recursive: true });
    await mkdir(join(rootA, 'Blade Runner (1982)'), { recursive: true });
    await mkdir(join(rootB, 'Blade Runner (1982)'), { recursive: true });

    const { rows: [rA] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [rootA]);
    const { rows: [rB] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ($1, 'movie') returning id`, [rootB]);
    const { rows: [t4k] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config) values ('4K Remux', '{"tier":"uhd"}') returning id`,
    );

    const arrivalDir = join(rootA, 'Arrival (2016)');
    const arrivalVideo = join(arrivalDir, 'Arrival (2016).mkv');
    const arrivalSub = join(arrivalDir, 'Arrival (2016).en.srt');
    const arrivalNfo = join(arrivalDir, 'movie.nfo');
    const arrivalPoster = join(arrivalDir, 'poster.jpg');
    await writeFile(arrivalVideo, 'video-bytes');
    await writeFile(arrivalSub, '1\n00:00:01,000 --> 00:00:02,000\nHello\n');
    await writeFile(arrivalNfo, '<movie><title>Arrival</title></movie>');
    await writeFile(arrivalPoster, 'jpg-bytes');

    const brDir = join(rootA, 'Blade Runner (1982)');
    const brVideo = join(brDir, 'Blade Runner (1982).mkv');
    await writeFile(brVideo, 'br-bytes');
    // Plant a collision file in rootB for Blade Runner so per-item error isolation is exercised
    await writeFile(join(rootB, 'Blade Runner (1982)', 'Blade Runner (1982).mkv'), 'existing-collision');

    const { rows: [m1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, monitored, added_at, tags)
       values ('movie', 'Arrival', 2016, $1, $2, false, now(), array['sci-fi','old-tag']) returning id`,
      [arrivalDir, rA!.id],
    );
    const { rows: [m2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, root_folder_id, monitored, added_at)
       values ('movie', 'Blade Runner', 1982, $1, $2, true, now()) returning id`,
      [brDir, rA!.id],
    );
    await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 11, '{}')`, [m1!.id, arrivalVideo]);
    await db.query(`insert into file (work_id, path, size, facts) values ($1, $2, 8, '{}')`, [m2!.id, brVideo]);

    // 1. Unified 'edit': monitor + quality target + tags + root move with files + media server notification
    const editRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: {
        workIds: [m1!.id, m2!.id],
        action: 'edit',
        monitored: true,
        targetId: t4k!.id,
        addTags: ['Favorites', '4K'],
        removeTags: ['old-tag'],
        rootFolderId: rB!.id,
        moveFiles: true,
        notifyMediaServers: true,
      },
    });
    assert.equal(editRes.statusCode, 200);
    const editBody = editRes.json();
    assert.equal(editBody.ok, true);
    assert.equal(editBody.movedFiles, 1);
    assert.equal(editBody.notifiedServers, 1);
    // Blade Runner collided in rootB, while Arrival succeeded cleanly
    assert.equal(editBody.errors?.length, 1);
    assert.equal(editBody.errors[0].workId, m2!.id);
    assert.match(editBody.errors[0].error, /already exists/i);

    // Arrival's video + subtitle + movie.nfo + poster.jpg moved to rootB
    const destArrivalDir = join(rootB, 'Arrival (2016)');
    for (const name of ['Arrival (2016).mkv', 'Arrival (2016).en.srt', 'movie.nfo', 'poster.jpg']) {
      assert.equal(await access(join(destArrivalDir, name)).then(() => true, () => false), true, `${name} moved to rootB`);
    }
    const { rows: [m1Row] } = await db.query<{ monitored: boolean; target_id: string | null; root_folder_id: string | null; tags: string[] }>(
      `select monitored, target_id, root_folder_id, tags from work where id = $1`,
      [m1!.id],
    );
    assert.equal(m1Row!.monitored, true);
    assert.equal(m1Row!.target_id, t4k!.id);
    assert.equal(m1Row!.root_folder_id, rB!.id);
    assert.deepEqual(m1Row!.tags, ['4k', 'favorites', 'sci-fi']);
    assert.ok(refreshedBatches.length >= 1, 'media servers notified after file move');

    // 2. Library filtering by targetId and rootFolderId + /api/library/ids
    const byTarget = await app.inject({ method: 'GET', url: `/api/library/page?type=movie&targetId=${t4k!.id}` });
    assert.equal(byTarget.statusCode, 200);
    assert.equal(byTarget.json().total, 2);
    assert.equal(byTarget.json().items.find((i: { id: string }) => i.id === m1!.id)?.rootFolderId, rB!.id);

    const byRootB = await app.inject({ method: 'GET', url: `/api/library/ids?type=movie&rootFolderId=${rB!.id}` });
    assert.equal(byRootB.statusCode, 200);
    assert.deepEqual(byRootB.json(), { total: 1, ids: [m1!.id], truncated: false });

    // 3. Explicit notify-servers action
    refreshedBatches.length = 0;
    const notifyRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m1!.id], action: 'notify-servers' },
    });
    assert.equal(notifyRes.statusCode, 200);
    assert.equal(notifyRes.json().notifiedServers, 1);
    assert.equal(refreshedBatches.length, 1);
    assert.ok(refreshedBatches[0]!.some((p) => p.includes('Arrival (2016)')));

    // 4. Bulk refresh-metadata & set-ordering on a TV series
    const { rows: [show] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('series', 'Firefly', 2002, true, now()) returning id`,
    );
    const ordRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [show!.id], action: 'set-ordering', ordering: 'dvd' },
    });
    assert.equal(ordRes.statusCode, 200);
    assert.equal(ordRes.json().updated, 1);
    const { rows: [showRow] } = await db.query<{ ordering: string }>(`select metadata->>'ordering' as ordering from work where id = $1`, [show!.id]);
    assert.equal(showRow!.ordering, 'dvd');

    const metaRes = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m1!.id, show!.id], action: 'refresh-metadata' },
    });
    assert.equal(metaRes.statusCode, 200);
    assert.equal(metaRes.json().updated, 2);
    const { rows: jobs } = await db.query<{ kind: string }>(`select kind from job where kind = 'refresh-metadata'`);
    assert.equal(jobs.length, 2);

    // 5. Bulk remove: keep files (deleteFiles: false) vs recycle files & notify media servers (deleteFiles: true)
    const rmKeep = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m2!.id], action: 'remove', deleteFiles: false },
    });
    assert.equal(rmKeep.statusCode, 200);
    assert.equal(rmKeep.json().updated, 1);
    assert.equal(await access(brVideo).then(() => true, () => false), true, 'file kept on disk when deleteFiles=false');

    refreshedBatches.length = 0;
    const rmDel = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m1!.id], action: 'remove', deleteFiles: true, notifyMediaServers: true },
    });
    assert.equal(rmDel.statusCode, 200);
    assert.equal(rmDel.json().updated, 1);
    assert.equal(rmDel.json().movedFiles, 1);
    assert.equal(rmDel.json().notifiedServers, 1);
    assert.equal(await access(join(destArrivalDir, 'Arrival (2016).mkv')).then(() => true, () => false), false, 'video recycled from destination');
    assert.equal(refreshedBatches.length, 1, 'media servers notified after file removal');
  } finally {
    refreshHook.refresh = prevRefresh;
    await app.close();
  }
});
