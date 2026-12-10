import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { preset } from '@muse/quality';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { proposeImports } from '../src/folder-import.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;

async function withDb(fn: (db: pg.Pool) => Promise<void>) {
  const schema = `arrdeep_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  await setup.query(`create schema ${schema}`);
  await setup.query(`set search_path to ${schema}, public`);
  await migrate(setup);
  await setup.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    await fn(db);
  } finally {
    await db.end();
    const drop = new pg.Client({ connectionString: url });
    await drop.connect();
    await drop.query(`drop schema if exists ${schema} cascade`);
    await drop.end();
  }
}

test('Quality Target live sample tester (custom rules) & upgradeStatus on GET /api/works/:id', { skip: !url && 'DATABASE_URL not set' }, async () => {
  await withDb(async (db) => {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

    const cfg = {
      ...preset('best4kHdr'),
      customRules: [
        { label: 'IMAX', pattern: 'IMAX', rule: 'prefer' as const },
        { label: 'No HC', pattern: 'KORSUB', rule: 'never' as const },
      ],
    };
    const res = await app.inject({
      method: 'POST',
      url: '/api/quality/test',
      headers: { cookie },
      payload: {
        config: cfg,
        sampleTitles: [
          'Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.IMAX.H.265-FLUX',
          'Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR.DDP5.1.Atmos.H.265-FLUX',
          'Dune.Part.Two.2024.2160p.WEB-DL.KORSUB.H.265-BAD',
        ],
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.total, 3);
    assert.equal(body.accepted, 2);
    assert.ok(body.chosen.includes('IMAX'));

    // Work detail returns upgradeStatus showing why a 720p movie wants an upgrade under default 1080p target
    const { rows: [w] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'The Batman', 2022, now()) returning id`);
    await db.query(`insert into file (work_id, path, size, release_title, facts) values ($1, '/movies/batman.mkv', 2000000000, 'The.Batman.2022.720p.WEB-DL.H.264-GRP', '{"resolution":"720p","source":"webdl"}')`, [w!.id]);
    const workRes = await app.inject({ method: 'GET', url: `/api/works/${w!.id}`, headers: { cookie } });
    assert.equal(workRes.statusCode, 200);
    assert.equal(workRes.json().upgradeStatus.wanted, true);
    assert.ok(typeof workRes.json().upgradeStatus.summary === 'string' && workRes.json().upgradeStatus.summary.length > 0);
    await app.close();
  });
});

test('Series monitoring presets, direct release blocklisting, and Lidarr artist monitoring + search', { skip: !url && 'DATABASE_URL not set' }, async () => {
  await withDb(async (db) => {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

    // TV show with Season 1 (1 ep with file, 1 ep missing) and Season 2 (1 future ep)
    const { rows: [show] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now()) returning id`);
    const { rows: [s1] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering, monitored) values ($1, 'season', '{"aired":{"season":1}}', true) returning id`, [show!.id]);
    const { rows: [s2] } = await db.query<{ id: string }>(`insert into unit (work_id, kind, numbering, monitored) values ($1, 'season', '{"aired":{"season":2}}', true) returning id`, [show!.id]);
    const { rows: [e1] } = await db.query<{ id: string }>(`insert into unit (work_id, parent_id, kind, air_date, numbering, monitored) values ($1, $2, 'episode', '2022-02-18', '{"aired":{"season":1,"episode":1}}', true) returning id`, [show!.id, s1!.id]);
    await db.query(`insert into unit (work_id, parent_id, kind, air_date, numbering, monitored) values ($1, $2, 'episode', '2022-02-25', '{"aired":{"season":1,"episode":2}}', true)`, [show!.id, s1!.id]);
    await db.query(`insert into unit (work_id, parent_id, kind, air_date, numbering, monitored) values ($1, $2, 'episode', '2099-01-01', '{"aired":{"season":2,"episode":1}}', true)`, [show!.id, s2!.id]);
    await db.query(`insert into file (work_id, unit_ids, path, size) values ($1, array[$2]::uuid[], '/tv/s01e01.mkv', 1000)`, [show!.id, e1!.id]);

    const checkMonitored = async () =>
      (await db.query<{ s: number; e: number; m: boolean }>(`select (numbering->'aired'->>'season')::int as s, (numbering->'aired'->>'episode')::int as e, monitored as m from unit where work_id = $1 and kind = 'episode' order by 1, 2`, [show!.id])).rows;

    // Missing preset: only S01E02 and S02E01 (S01E01 already has a file!)
    await app.inject({ method: 'POST', url: `/api/works/${show!.id}/monitor-preset`, headers: { cookie }, payload: { preset: 'missing' } });
    assert.deepEqual(await checkMonitored(), [{ s: 1, e: 1, m: false }, { s: 1, e: 2, m: true }, { s: 2, e: 1, m: true }]);

    // Latest season preset: only Season 2
    await app.inject({ method: 'POST', url: `/api/works/${show!.id}/monitor-preset`, headers: { cookie }, payload: { preset: 'latest-season' } });
    assert.deepEqual(await checkMonitored(), [{ s: 1, e: 1, m: false }, { s: 1, e: 2, m: false }, { s: 2, e: 1, m: true }]);

    // Direct blocklist from Interactive Search
    const bl = await app.inject({ method: 'POST', url: `/api/works/${show!.id}/blocklist`, headers: { cookie }, payload: { title: 'Severance.S02E01.FAKE-GRP', guid: 'fake-1' } });
    assert.equal(bl.statusCode, 201);
    const { rows: blRows } = await db.query<{ title: string }>(`select title from blocklist where work_id = $1`, [show!.id]);
    assert.equal(blRows[0]!.title, 'Severance.S02E01.FAKE-GRP');

    // Artist album monitoring strategy + search missing albums
    const { rows: [artist] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('artist', 'Radiohead', now()) returning id`);
    await db.query(`insert into work (kind, title, year, added_at, monitored, metadata) values
      ('album', 'OK Computer', 1997, now(), true, $1),
      ('album', 'Future Album', 2099, now(), true, $2)`, [
      { parentWorkId: artist!.id, releaseDate: '1997-05-21' },
      { parentWorkId: artist!.id, releaseDate: '2099-05-01' },
    ]);
    const mRes = await app.inject({ method: 'PATCH', url: `/api/music/artists/${artist!.id}/monitor`, headers: { cookie }, payload: { monitorAlbums: 'future', applyToExisting: true } });
    assert.equal(mRes.statusCode, 200);
    assert.equal(mRes.json().albumsUpdated, 2);

    const sRes = await app.inject({ method: 'POST', url: `/api/music/artists/${artist!.id}/search-missing`, headers: { cookie } });
    assert.equal(sRes.statusCode, 202);
    assert.equal(sRes.json().queued, 1); // only Future Album is monitored!
    await app.close();
  });
});

test('Download queue recovery (retry one, retry all failed, clear failed)', { skip: !url && 'DATABASE_URL not set' }, async () => {
  await withDb(async (db) => {
    const app = buildApp({ db });
    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
    const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

    const { rows: [w1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Movie A', 2024, now()) returning id`);
    const { rows: [w2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Movie B', 2024, now()) returning id`);
    const { rows: [g1] } = await db.query<{ id: string }>(`insert into grab (work_id, release, status, error, verdict) values ($1, '{"title":"Movie.A.BAD","guid":"g1"}', 'failed', 'Stalled', '1080p WEB-DL') returning id`, [w1!.id]);
    await db.query(`insert into grab (work_id, release, status, error, verdict) values ($1, '{"title":"Movie.B.BAD","guid":"g2"}', 'failed', 'Corrupt', '1080p BluRay')`, [w2!.id]);

    // Queue returns verdict
    const q = await app.inject({ method: 'GET', url: '/api/queue', headers: { cookie } });
    assert.equal(q.json().find((x: { id: string }) => x.id === g1!.id).verdict, '1080p WEB-DL');

    // Retry one
    const r1 = await app.inject({ method: 'POST', url: `/api/queue/${g1!.id}/retry`, headers: { cookie } });
    assert.equal(r1.statusCode, 202);

    // Retry all remaining failed
    const rAll = await app.inject({ method: 'POST', url: '/api/queue/retry-failed', headers: { cookie } });
    assert.equal(rAll.statusCode, 200);
    assert.equal(rAll.json().retried, 1);

    const { rows: bl } = await db.query(`select title from blocklist order by title`);
    assert.deepEqual(bl.map((r) => r.title), ['Movie.A.BAD', 'Movie.B.BAD']);

    // Clear failed
    await db.query(`insert into grab (work_id, release, status, error) values ($1, '{"title":"Old.Fail"}', 'failed', 'Old')`, [w1!.id]);
    const clr = await app.inject({ method: 'DELETE', url: '/api/queue/failed', headers: { cookie } });
    assert.equal(clr.json().cleared, 1);
    await app.close();
  });
});

test('Manual folder import 2.0: Music audio matching, upgrade-safety downgrade warning, and quick-pick roots', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'muse-import2-'));
  try {
    await mkdir(join(dir, 'Radiohead', 'In Rainbows (2007)'), { recursive: true });
    await writeFile(join(dir, 'Radiohead', 'In Rainbows (2007)', '01 15 Step.flac'), 'fake-flac');
    await writeFile(join(dir, 'Dune.2021.720p.WEB-DL.mkv'), 'fake-720p');

    await withDb(async (db) => {
      const app = buildApp({ db });
      const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'password123' } });
      const cookie = setup.headers['set-cookie']!.toString().split(';')[0]!;

      await db.query(`insert into root_folder (path, kind) values ('/media/movies', 'movie')`);
      const { rows: [album] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, added_at, metadata) values ('album', 'In Rainbows', 2007, now(), '{"artistName":"Radiohead"}') returning id`,
      );
      const { rows: [dune] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`,
      );
      await db.query(`insert into file (work_id, path, size, facts) values ($1, '/media/movies/Dune.2160p.mkv', 50000000000, '{"resolution":"2160p","source":"remux"}')`, [dune!.id]);

      const { files } = await proposeImports(db, dir);
      const audio = files.find((f) => f.mediaKind === 'audio');
      const video = files.find((f) => f.mediaKind === 'video');
      assert.ok(audio, 'FLAC file proposed');
      assert.equal(audio!.match?.workId, album!.id);
      assert.equal(audio!.confidence, 'high');
      assert.equal(audio!.quality, 'FLAC');

      assert.ok(video, 'MKV file proposed');
      assert.equal(video!.match?.workId, dune!.id);
      assert.ok(video!.downgradeWarning?.includes('2160p'), 'warns when existing copy is higher resolution');

      const rootsRes = await app.inject({ method: 'GET', url: '/api/import-files/roots', headers: { cookie } });
      assert.equal(rootsRes.statusCode, 200);
      assert.ok(rootsRes.json().some((r: { path: string }) => r.path === '/media/movies'));
      await app.close();
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
