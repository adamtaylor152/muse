import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type pg from 'pg';
import type { Tmdb } from '@muse/metadata';
import { preset } from '@muse/quality';
import { buildApp } from '../src/app.ts';
import { NAMING_PRESETS, previewNaming } from '../src/acquire.ts';
import { runRetention } from '../src/retention.ts';
import { evaluateSmartCollection } from '../src/smart-collections.ts';
import { skip, testDb } from './db.ts';

async function withDb(name: string, fn: (db: pg.Pool) => Promise<void>) {
  const ctx = await testDb(name);
  try {
    await fn(ctx.db);
  } finally {
    await ctx.drop();
  }
}

test('Naming Format Studio 2.0: Plex/Jellyfin/MediaInfo presets, live preview, and library bulk rename', { skip }, () =>
  withDb('naming_studio', async (db) => {
    const plexPreview = previewNaming(NAMING_PRESETS.plex!.format, 'smart');
    assert.match(plexPreview.movie, /\{tmdb-133701\}/);
    assert.match(plexPreview.movie, /\{edition-Extended\}/);
    assert.match(plexPreview.episode, /\{tvdb-170551\}/);

    const jfPreview = previewNaming(NAMING_PRESETS.jellyfin!.format, 'smart');
    assert.match(jfPreview.movie, /\[tmdbid-133701\]/);
    assert.match(jfPreview.episode, /\[tvdbid-170551\]/);

    const dir = await mkdtemp(join(tmpdir(), 'muse-naming-'));
    try {
      const movieDir = join(dir, 'Arrival (2016)');
      await mkdir(movieDir, { recursive: true });
      const oldFile = join(movieDir, 'arrival-raw.mkv');
      await writeFile(oldFile, 'video');

      const { rows: [root] } = await db.query<{ id: string }>(
        `insert into root_folder (path, kind) values ($1, 'movie') returning id`,
        [dir],
      );
      const { rows: [work] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, path, root_folder_id, monitored, added_at)
         values ('movie', 'Arrival', 2016, $1, $2, true, now()) returning id`,
        [movieDir, root!.id],
      );
      await db.query(
        `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '329865', $1, 'current')`,
        [work!.id],
      );
      await db.query(
        `insert into file (work_id, path, size, release_title, facts)
         values ($1, $2, 1000, 'Arrival.2016.2160p.WEB-DL.DV.H.265-ZQFA', '{"resolution":"2160p","source":"webdl","hdr":["dv"],"videoCodec":"h265","releaseGroup":"ZQFA"}'::jsonb)`,
        [work!.id, oldFile],
      );

      const app = buildApp({ db });
      const presetsRes = await app.inject({ method: 'GET', url: '/api/naming/presets' });
      assert.equal(presetsRes.statusCode, 200);
      assert.ok(presetsRes.json().presets.some((p: { id: string }) => p.id === 'plex'));

      await app.inject({
        method: 'PUT',
        url: '/api/settings/media',
        payload: { naming: NAMING_PRESETS.plex!.format },
      });

      const planRes = await app.inject({ method: 'GET', url: '/api/rename/library' });
      assert.equal(planRes.statusCode, 200);
      const plan = planRes.json();
      assert.equal(plan.totalFiles, 1);
      assert.match(plan.items[0].to, /\{tmdb-329865\}/);

      const applyRes = await app.inject({ method: 'POST', url: '/api/rename/library', payload: {} });
      assert.equal(applyRes.statusCode, 200);
      assert.equal(applyRes.json().renamed, 1);
      assert.equal(await stat(plan.items[0].to).then(() => true, () => false), true);
      await app.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }));

test('Release Push API (autobrr / cross-seed): dry-run evaluation, live grab, and unmatched ignore', { skip }, () =>
  withDb('release_push', async (db) => {
    const { rows: [qt] } = await db.query<{ id: string }>(
      `insert into quality_target (name, config, is_default) values ('1080p', $1, true) returning id`,
      [preset('balanced1080p')],
    );
    await db.query(
      `insert into work (kind, title, year, monitored, added_at, target_id) values ('movie', 'Interstellar', 2014, true, now(), $1)`,
      [qt!.id],
    );
    await db.query(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('Qbit', 'qbittorrent', '{"url":"http://qbit.local"}'::jsonb, true, 'movies')`,
    );

    const added: string[] = [];
    const mockFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/auth/login')) return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=1' } });
      if (s.includes('/torrents/add')) { added.push(s); return new Response('Ok.', { status: 200 }); }
      return Response.json([]);
    }) as typeof fetch;

    const app = buildApp({ db, fetch: mockFetch });

    // Unmatched title is cleanly ignored
    const miss = await app.inject({
      method: 'POST',
      url: '/api/release/push',
      payload: { title: 'Unknown.Movie.2025.1080p.WEB-DL-GRP', downloadUrl: 'magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', protocol: 'torrent' },
    });
    assert.equal(miss.statusCode, 200);
    assert.equal(miss.json().matched, false);
    assert.equal(miss.json().decision, 'ignored');

    // Dry-run matches Interstellar and predicts would-grab without hitting download client
    const dry = await app.inject({
      method: 'POST',
      url: '/api/release/push',
      payload: {
        title: 'Interstellar.2014.1080p.BluRay.H.264-GRP',
        downloadUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        protocol: 'torrent',
        indexer: 'autobrr-ipt',
        sizeBytes: 4_000_000_000,
        seeders: 40,
        dryRun: true,
      },
    });
    assert.equal(dry.statusCode, 200);
    assert.equal(dry.json().decision, 'would-grab');
    assert.equal(added.length, 0);

    // Live push grabs immediately!
    const live = await app.inject({
      method: 'POST',
      url: '/api/release/push',
      payload: {
        title: 'Interstellar.2014.1080p.BluRay.H.264-GRP',
        downloadUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        protocol: 'torrent',
        indexer: 'autobrr-ipt',
        sizeBytes: 4_000_000_000,
        seeders: 40,
      },
    });
    assert.equal(live.statusCode, 200);
    assert.equal(live.json().decision, 'grabbed');
    assert.ok(live.json().grabId);
    assert.equal(added.length, 1);
    await app.close();
  }));

test('Cross-library Tags: PATCH, bulk add/remove, libraryPage filter, Smart Collections, and Retention exclusion', { skip }, () =>
  withDb('tags_auto', async (db) => {
    const { rows: [m1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, metadata)
       values ('movie', 'Spirited Away', 2001, true, now() - interval '90 days', '{"watch":{"viewCount":2,"lastViewedAt":1600000000}}'::jsonb) returning id`,
    );
    const { rows: [m2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at, metadata)
       values ('movie', 'Disposable Action', 2019, true, now() - interval '90 days', '{"watch":{"viewCount":1,"lastViewedAt":1600000000}}'::jsonb) returning id`,
    );
    await db.query(`insert into file (work_id, path, size, facts) values ($1, '/m/s.mkv', 1000, '{}'::jsonb), ($2, '/m/d.mkv', 1000, '{}'::jsonb)`, [m1!.id, m2!.id]);

    const app = buildApp({ db });
    // Tag via PATCH
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/works/${m1!.id}`,
      payload: { tags: ['Anime', 'Keep Forever'] },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.deepEqual(patchRes.json().tags, ['anime', 'keep-forever']);

    // Bulk add-tag & remove-tag
    const bulkAdd = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m1!.id, m2!.id], action: 'add-tag', tag: '4K Club' },
    });
    assert.equal(bulkAdd.statusCode, 200);
    assert.equal(bulkAdd.json().updated, 2);

    const bulkRm = await app.inject({
      method: 'POST',
      url: '/api/works/bulk',
      payload: { workIds: [m2!.id], action: 'remove-tag', tag: '4k-club' },
    });
    assert.equal(bulkRm.statusCode, 200);

    // GET /api/tags & library page tag filter
    const tagsRes = await app.inject({ method: 'GET', url: '/api/tags' });
    assert.equal(tagsRes.statusCode, 200);
    assert.ok(tagsRes.json().some((t: { tag: string }) => t.tag === 'keep-forever'));

    const pageRes = await app.inject({ method: 'GET', url: '/api/library/page?type=movie&tag=anime' });
    assert.equal(pageRes.statusCode, 200);
    assert.equal(pageRes.json().total, 1);
    assert.equal(pageRes.json().items[0].id, m1!.id);

    // Smart Collection rule matching by tag
    const scItems = await evaluateSmartCollection(db, { mediaType: 'movie', rules: { tags: ['anime'] }, sortBy: 'added', limitCount: 20 });
    assert.equal(scItems.length, 1);
    assert.equal(scItems[0]!.id, m1!.id);

    // Retention excludes 'keep-forever' tagged movies automatically!
    await app.inject({
      method: 'PUT',
      url: '/api/settings/retention',
      payload: { keepDaysAfterWatched: 30, graceDays: 7, excludeTags: ['keep-forever'] },
    });
    await runRetention(db);
    const { rows: queued } = await db.query<{ work_id: string }>(`select work_id from retention_item where status = 'queued'`);
    assert.deepEqual(queued.map((r) => r.work_id), [m2!.id]);
    await app.close();
  }));

test('First-Run Setup Checklist & Movie Franchises (Complete the Series)', { skip }, () =>
  withDb('onboarding_franchises', async (db) => {
    const mockTmdb = {
      async movie(id: number) {
        if (id === 693134) {
          return {
            id: 693134,
            title: 'Dune: Part Two',
            release_date: '2024-02-27',
            poster_path: '/d2.jpg',
            overview: 'Part two.',
            belongs_to_collection: { id: 726871, name: 'Dune Collection', poster_path: '/dune-col.jpg' },
          };
        }
        return {};
      },
      async get(path: string) {
        if (path === '/collection/726871') {
          return {
            id: 726871,
            name: 'Dune Collection',
            poster_path: '/dune-col.jpg',
            parts: [
              { id: 438631, title: 'Dune', release_date: '2021-09-15', poster_path: '/d1.jpg' },
              { id: 693134, title: 'Dune: Part Two', release_date: '2024-02-27', poster_path: '/d2.jpg' },
            ],
          };
        }
        return {};
      },
    } as unknown as Tmdb;

    const { rows: [dune1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, monitored, added_at) values ('movie', 'Dune', 2021, true, now()) returning id`,
    );
    await db.query(
      `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '438631', $1, 'current')`,
      [dune1!.id],
    );
    await db.query(
      `insert into source_record (provider, namespace, value, payload)
       values ('tmdb', 'movie', '438631', '{"id":438631,"title":"Dune","release_date":"2021-09-15","belongs_to_collection":{"id":726871,"name":"Dune Collection","poster_path":"/dune-col.jpg"}}'::jsonb)`,
    );
    await db.query(`insert into file (work_id, path, size, facts) values ($1, '/movies/Dune.mkv', 5000, '{"resolution":"2160p"}'::jsonb)`, [dune1!.id]);

    const app = buildApp({ db, tmdb: mockTmdb });

    // 1. First-run onboarding checklist starts incomplete, then dismisses cleanly
    const onb1 = await app.inject({ method: 'GET', url: '/api/system/onboarding' });
    assert.equal(onb1.statusCode, 200);
    assert.equal(onb1.json().complete, false);
    assert.equal(onb1.json().dismissed, false);

    const dis = await app.inject({ method: 'POST', url: '/api/system/onboarding/dismiss', payload: { dismissed: true } });
    assert.equal(dis.statusCode, 200);
    const onb2 = await app.inject({ method: 'GET', url: '/api/system/onboarding' });
    assert.equal(onb2.json().dismissed, true);

    // 2. Movie Franchises detects Dune Collection (1 of 2 in library, 1 missing)
    const f1 = await app.inject({ method: 'GET', url: '/api/franchises' });
    assert.equal(f1.statusCode, 200);
    const list = f1.json();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'Dune Collection');
    assert.equal(list[0].ownedCount, 1);
    assert.equal(list[0].missingCount, 1);

    // 3. Monitor & add missing adds Dune: Part Two automatically!
    const mon = await app.inject({
      method: 'POST',
      url: '/api/franchises/726871/monitor',
      payload: { monitored: true, addMissing: true },
    });
    assert.equal(mon.statusCode, 200);
    assert.equal(mon.json().added, 1);

    const f2 = await app.inject({ method: 'GET', url: '/api/franchises' });
    assert.equal(f2.json()[0].missingCount, 0);
    assert.equal(f2.json()[0].monitored, true);
    await app.close();
  }));
