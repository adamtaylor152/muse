import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { HttpError, Tmdb } from '@muse/metadata';
import { parse } from '@muse/parser';
import { waitForBulkAttention } from '../src/attention-bulk.ts';
import { applyChanges, feedSync, rematchWork, reportRuleTags } from '../src/changes.ts';
import { raise } from '../src/jobs.ts';
import { BUILTIN_QUALITY_PACKS, fetchQualityPacks } from '../src/quality-packs.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('changes')); });
after(async () => { if (url) await drop(); });

const work = async (title: string, alias: [string, string, string], withFile?: string) => {
  const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ('series', $1, now()) returning id`, [title]);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ($1, $2, $3, $4)`, [...alias, w.id]);
  if (withFile) await db.query(`insert into file (work_id, path, size) values ($1, $2, 1)`, [w.id, withFile]);
  return w.id as string;
};

test('a TVDB merge of two library titles becomes one card, and the merge can be undone', { skip }, async () => {
  const dupe = await work('Night Harbour', ['tvdb', 'series', '1001'], '/tv/a.mkv');
  const keep = await work('Night Harbor', ['tvdb', 'series', '2002'], '/tv/b.mkv');
  const app = buildApp({ db });

  // Through the feed protocol.
  const feed = (async () => Response.json({ events: [{ kind: 'redirected', provider: 'tvdb', namespace: 'series', value: '1001', redirectTo: '2002', at: 0 }], cursor: '7', more: false })) as unknown as typeof fetch;
  assert.equal(await feedSync(db, 'http://feed', feed), 1);
  const lib = (await app.inject({ url: '/api/library' })).json();
  assert.deepEqual(lib.map((e: { id: string }) => e.id), [keep], 'one card');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [keep])).rows[0].n, 2, 'files moved over');
  assert.deepEqual((await db.query(`select status, redirect_to from external_id where value = '1001'`)).rows[0], { status: 'redirected', redirect_to: '2002' });

  const merged = (await app.inject({ url: '/api/activity' })).json().find((a: { kind: string }) => a.kind === 'merged');
  assert.ok(merged.undoable);
  assert.equal((await app.inject({ method: 'POST', url: `/api/activity/${merged.id}/undo` })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/library' })).json().length, 2, 'split again');
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [dupe])).rows[0].n, 1);
  await app.close();
});

test('upstream deletes never touch files: works go to Needs attention, episodes are orphaned', { skip }, async () => {
  const id = await work('Gone Show', ['tmdb', 'tv', '999'], '/tv/gone.mkv');
  const { rows: [u] } = await db.query(`insert into unit (work_id, kind) values ($1, 'episode') returning id`, [id]);
  await db.query(`insert into external_id (provider, namespace, value, unit_id) values ('tvdb', 'episode', '55', $1)`, [u.id]);
  await applyChanges(db, [
    { kind: 'deleted', provider: 'tmdb', namespace: 'tv', value: '999', at: 0 },
    { kind: 'deleted', provider: 'tvdb', namespace: 'episode', value: '55', at: 0 },
    { kind: 'deleted', provider: 'tmdb', namespace: 'tv', value: 'not-ours', at: 0 },
  ]);
  assert.equal((await db.query(`select count(*)::int as n from file where work_id = $1`, [id])).rows[0].n, 1);
  assert.equal((await db.query(`select status from unit where id = $1`, [u.id])).rows[0].status, 'orphaned');
  const { rows } = await db.query(`select title, actions from attention where kind = 'metadata-deleted'`);
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /TMDB removed Gone Show/);
  assert.equal(rows[0].actions[0].action, 'rematch');
});

test('feed sync takes a newer attribute pack, keeps it, and the parser uses it', { skip }, async () => {
  let version = 3;
  const feed = (async (input: string) => String(input).endsWith('/packs/attributes')
    ? Response.json({ version, streamingServices: ['MUBI'] })
    : Response.json({ events: [], cursor: '7', more: false })) as unknown as typeof fetch;
  await feedSync(db, 'http://feed', feed);
  assert.equal((await db.query(`select value->>'version' as v from setting where key = 'pack.attributes'`)).rows[0].v, '3');
  assert.equal(parse('Film.2020.1080p.MUBI.WEB-DL-GRP').streamingService, 'MUBI');
  version = 2;
  await feedSync(db, 'http://feed', feed);
  assert.equal((await db.query(`select value->>'version' as v from setting where key = 'pack.attributes'`)).rows[0].v, '3', 'never goes back');
});

test('custom-rule patterns go to the feed only when shared, and each only once', { skip }, async () => {
  await db.query(`insert into quality_target (name, config) values ('Rules', $1)`, [{ name: 'Rules', criteriaOrder: [], customRules: [{ pattern: '\\bAV1F\\b', rule: 'prefer' }] }]);
  const posts: string[][] = [];
  const feed = (async (_: string, init?: RequestInit) => { posts.push(JSON.parse(String(init!.body)).patterns); return Response.json({ ok: true }); }) as unknown as typeof fetch;
  await reportRuleTags(db, 'http://feed', feed);
  assert.equal(posts.length, 0, 'off by default');
  await db.query(`insert into setting (key, value) values ('shareRuleTags', 'true')`);
  await reportRuleTags(db, 'http://feed', feed);
  await reportRuleTags(db, 'http://feed', feed);
  assert.deepEqual(posts, [['\\bAV1F\\b']]);
});

test('a reordered series re-syncs its episodes', { skip }, async () => {
  const id = await work('Reorder Show', ['tvdb', 'series', '3003']);
  await applyChanges(db, [{ kind: 'reordered', provider: 'tvdb', namespace: 'series', value: '3003', at: 0 }]);
  assert.equal((await db.query(`select count(*)::int as n from job where kind = 'sync-episodes' and payload->>'workId' = $1`, [id])).rows[0].n, 1);
});

test('MUSE ships no named release groups', async () => {
  const pack = JSON.parse(await readFile(new URL('../packs/attributes.json', import.meta.url), 'utf8'));
  assert.equal(pack.groupLists, undefined);
  assert.ok(BUILTIN_QUALITY_PACKS.every((p) => !p.target.groups));
  // Packs from the aggregator lose any groups they carry.
  const agg = { qualityPacks: async () => ({ version: '9', packs: [{ ...BUILTIN_QUALITY_PACKS[0]!, target: { ...BUILTIN_QUALITY_PACKS[0]!.target, groups: { trusted: ['ZQREMOTE'] } } }] }) };
  const remote = await fetchQualityPacks(agg as never);
  assert.equal(remote.source, 'aggregator');
  assert.equal(remote.packs[0]!.target.groups, undefined);
});

test('the group-lists endpoint is gone', { skip }, async () => {
  const app = buildApp({ db });
  assert.equal((await app.inject({ url: '/api/quality/group-lists' })).statusCode, 404);
  await app.close();
});

test('Needs attention summary, pagination, bulk auto-match (TVDB, title+year, duplicate merge, unmatched folder), and bulk dismiss', { skip }, async () => {
  await db.query(`delete from attention`);

  // 1. Series with stale TMDB ID 1111 but valid TVDB ID 77777 -> should recover to TMDB 2222 via TVDB lookup
  const showTvdb = await work('Northern Lights', ['tmdb', 'tv', '1111'], '/tv/northern/s01e01.mkv');
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '77777', $1)`, [showTvdb]);
  await applyChanges(db, [{ kind: 'deleted', provider: 'tmdb', namespace: 'tv', value: '1111', at: 0 }]);

  // 2. Movie with stale TMDB ID 3333 that recovers to TMDB 4444 ALREADY owned by another library movie -> should merge cleanly
  const { rows: [canonRow] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Deck the Halls', 2006, now()) returning id`);
  const canonId = canonRow!.id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '4444', $1)`, [canonId]);
  const { rows: [staleDupRow] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Movie-Deck The Halls', 2006, now()) returning id`);
  const staleDupId = staleDupRow!.id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '3333', $1)`, [staleDupId]);
  await db.query(`insert into file (work_id, path, size) values ($1, '/movies/deck-dup.mkv', 1)`, [staleDupId]);
  await applyChanges(db, [{ kind: 'deleted', provider: 'tmdb', namespace: 'movie', value: '3333', at: 0 }]);

  // 3. Movie truly gone upstream (no TMDB match anywhere)
  const { rows: [goneRow] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Nonexistent Obscure Film ZZZ', 1971, now()) returning id`);
  const goneId = goneRow!.id;
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '5555', $1)`, [goneId]);
  await applyChanges(db, [{ kind: 'deleted', provider: 'tmdb', namespace: 'movie', value: '5555', at: 0 }]);

  // 4. Unmatched folder item with tight-hyphen prefix that our updated matcher can now identify
  const { rows: [rootRow] } = await db.query<{ id: string }>(`insert into root_folder (path, kind) values ('/movies-bulk-test', 'movie') returning id`);
  const rootId = rootRow!.id;
  await raise(db, {
    kind: 'unmatched-folder',
    title: 'Couldn’t identify “Hallmark-Hats Off to Christmas! [2013]”',
    detail: 'No TMDB match found.',
    actions: [{ label: 'Ignore', action: 'dismiss' }],
    dedupeKey: 'unmatched:/movies-bulk-test/Hallmark-Hats Off to Christmas! [2013]',
  });

  // 5. Unrelated info alert (must not be touched by metadata-deleted bulk actions)
  await raise(db, {
    kind: 'shared-folder',
    tone: 'info',
    title: 'Shared folder notice',
    actions: [{ label: 'Dismiss', action: 'dismiss' }],
    dedupeKey: 'shared-folder:test-bulk',
  });

  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/3/find/77777' && u.searchParams.get('external_source') === 'tvdb_id') {
        return Response.json({ movie_results: [], tv_results: [{ id: 2222, name: 'Northern Lights' }] });
      }
      if (u.pathname === '/3/search/movie') {
        const q = (u.searchParams.get('query') ?? '').toLowerCase();
        if (q.includes('deck the halls')) {
          return Response.json({ results: [{ id: 4444, title: 'Deck the Halls', release_date: '2006-11-22', popularity: 40, vote_count: 800 }] });
        }
        if (q.includes('hats off to christmas')) {
          return Response.json({ results: [{ id: 6666, title: 'Hats Off to Christmas!', release_date: '2013-12-14', popularity: 15, vote_count: 90 }] });
        }
        return Response.json({ results: [] });
      }
      return Response.json({ results: [] });
    },
  });

  const app = buildApp({ db, tmdb });
  try {
    // Summary & pagination work cleanly
    const sum1 = (await app.inject({ url: '/api/attention/summary' })).json();
    assert.equal(sum1.total, 5);
    assert.equal(sum1.problems, 4);
    assert.equal(sum1.info, 1);
    assert.equal(sum1.byKind.find((k: { kind: string }) => k.kind === 'metadata-deleted')?.count, 3);
    assert.equal(sum1.byKind.find((k: { kind: string }) => k.kind === 'metadata-deleted')?.canAutoMatch, true);

    const page1 = (await app.inject({ url: '/api/attention?kind=metadata-deleted&limit=2&offset=0' })).json();
    assert.equal(page1.length, 2);
    const page2 = (await app.inject({ url: '/api/attention?kind=metadata-deleted&limit=2&offset=2' })).json();
    assert.equal(page2.length, 1);

    // Run bulk auto-match keeping unmatched items for review
    const started = (await app.inject({
      method: 'POST',
      url: '/api/attention/bulk-rematch',
      payload: { kind: 'all', onUnmatched: 'keep' },
    })).json();
    assert.equal(started.started, true);
    assert.equal(started.status.total, 4);

    const finalStatus = await waitForBulkAttention(db);
    assert.equal(finalStatus.running, false);
    assert.equal(finalStatus.processed, 4);
    assert.equal(finalStatus.matched, 2, 'TVDB series + Hallmark unmatched folder both matched');
    assert.equal(finalStatus.merged, 1, 'duplicate movie merged into canonical TMDB 4444 entry');
    assert.equal(finalStatus.unmatched, 1, 'truly nonexistent movie remains unmatched');
    assert.equal(finalStatus.failed, 0);

    // Verify TVDB show got new TMDB ID 2222 and staleDup file moved to canon
    const tvTmdb = (await db.query(`select value from external_id where work_id = $1 and provider = 'tmdb' and status = 'current'`, [showTvdb])).rows[0];
    assert.equal(tvTmdb?.value, '2222');
    const canonFiles = (await db.query(`select count(*)::int as n from file where work_id = $1`, [canonId])).rows[0].n;
    assert.equal(canonFiles, 1);
    const folderWork = (await db.query(`select title from work where root_folder_id = $1`, [rootId])).rows[0];
    assert.equal(folderWork?.title, 'Hats Off to Christmas!');

    // Remaining open attention items: the 1 unmatched metadata-deleted + 1 unrelated shared-folder
    const sum2 = (await app.inject({ url: '/api/attention/summary' })).json();
    assert.equal(sum2.total, 2);

    // Bulk dismiss only metadata-deleted leaves shared-folder untouched
    const dis1 = (await app.inject({ method: 'POST', url: '/api/attention/bulk-dismiss', payload: { kind: 'metadata-deleted' } })).json();
    assert.equal(dis1.resolved, 1);
    const sum3 = (await app.inject({ url: '/api/attention/summary' })).json();
    assert.equal(sum3.total, 1);
    assert.equal(sum3.byKind[0]?.kind, 'shared-folder');

    // Direct rematchWork helper also returns skipped on merged work
    const skipped = await rematchWork(db, staleDupId, tmdb);
    assert.equal(skipped.status, 'skipped');

    // Bulk accept suggested matches: accepts all unmatched-folder rows with a "Use <Title>" action in one click (zero TMDB calls).
    const tvRootId = (await db.query<{ id: string }>(`insert into root_folder (path, kind) values ('/media/tv-bulk', 'series') returning id`)).rows[0]!.id;
    await raise(db, {
      kind: 'unmatched-folder',
      title: 'Couldn’t identify “mixed-ish”',
      detail: 'Closest match is mixed-ish (2019).',
      actions: [
        { label: 'Use mixed-ish', action: 'match-folder', payload: { dir: '/media/tv-bulk/mixed-ish', rootId: tvRootId, type: 'tv', tmdbId: 90260 } },
        { label: 'Ignore', action: 'dismiss' },
      ],
      dedupeKey: 'unmatched:/media/tv-bulk/mixed-ish',
    });
    await raise(db, {
      kind: 'unmatched-folder',
      title: 'Couldn’t identify “dinnerladies”',
      detail: 'Closest match is dinnerladies (1998).',
      actions: [
        { label: 'Use dinnerladies', action: 'match-folder', payload: { dir: '/media/tv-bulk/dinnerladies', rootId: tvRootId, type: 'tv', tmdbId: 4512 } },
        { label: 'Ignore', action: 'dismiss' },
      ],
      dedupeKey: 'unmatched:/media/tv-bulk/dinnerladies',
    });
    await raise(db, {
      kind: 'unmatched-folder',
      title: 'Couldn’t identify “NoSuggestionFolder”',
      detail: 'No TMDB match found.',
      actions: [{ label: 'Ignore', action: 'dismiss' }],
      dedupeKey: 'unmatched:/media/tv-bulk/NoSuggestionFolder',
    });

    const sumBeforeAccept = (await app.inject({ url: '/api/attention/summary' })).json();
    assert.equal(sumBeforeAccept.suggestedCount, 2, 'summary reports exact number of ready suggested matches');

    const acceptStart = (await app.inject({ method: 'POST', url: '/api/attention/bulk-accept-suggestions' })).json();
    assert.equal(acceptStart.started, true);
    assert.equal(acceptStart.status.mode, 'accept-suggestions');
    assert.equal(acceptStart.status.total, 2);

    const acceptDone = await waitForBulkAttention(db);
    assert.equal(acceptDone.running, false);
    assert.equal(acceptDone.matched, 2);
    assert.equal(acceptDone.failed, 0);

    const matchedTvWorks = (await db.query<{ title: string; path: string }>(
      `select title, path from work where root_folder_id = $1 order by title asc`,
      [tvRootId],
    )).rows;
    assert.deepEqual(matchedTvWorks, [
      { title: 'dinnerladies', path: '/media/tv-bulk/dinnerladies' },
      { title: 'mixed-ish', path: '/media/tv-bulk/mixed-ish' },
    ]);

    const sumAfterAccept = (await app.inject({ url: '/api/attention/summary' })).json();
    assert.equal(sumAfterAccept.suggestedCount, 0, 'all suggested matches resolved');
    assert.equal(sumAfterAccept.total, 2, 'non-suggested folder + shared-folder remain open');
  } finally {
    await app.close();
  }
});

test('Imported library cover art: viewport hydration on /api/library/page (TMDB, TVDB-only Sonarr, stale 404 recovery) & Music CAA fallback', { skip }, async () => {
  await db.query(`delete from file; delete from unit; delete from external_id; delete from source_record; delete from job; delete from work`);

  // 1. Imported Radarr movie with TMDB ID but no source_record / poster_path yet
  const { rows: [m1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Arrival', 2016, now()) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '329865', $1)`, [m1!.id]);
  await db.query(`insert into job (kind, payload, dedupe_key, priority) values ('refresh-metadata', $1, $2, -10)`, [{ workId: m1!.id }, `refresh-metadata:${m1!.id}`]);

  // 2. Imported Radarr movie with a STALE 404 TMDB ID 999999 that recovers by title+year to 438631
  const { rows: [m2] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now() - interval '1 minute') returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '999999', $1)`, [m2!.id]);

  // 3. Imported Sonarr series with ONLY a TVDB ID (no TMDB ID yet)
  const { rows: [s1] } = await db.query<{ id: string }>(`insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now()) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tvdb', 'series', '371980', $1)`, [s1!.id]);

  // 4. Imported Lidarr artist + album without work.metadata.poster_path (must fall back to Cover Art Archive via release_group MBID)
  const { rows: [art] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at) values ('artist', 'Radiohead', now()) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'artist', 'a74b1b7f-71a5-4011-9441-d0b5e4122711', $1)`, [art!.id]);
  const { rows: [alb] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, metadata) values ('album', 'OK Computer', 1997, now(), $1) returning id`,
    [{ parentWorkId: art!.id, artistName: 'Radiohead' }],
  );
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'release_group', 'b1392450-e666-3926-a536-22c65f834433', $1)`, [alb!.id]);

  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/3/movie/329865') {
        return Response.json({ id: 329865, title: 'Arrival', release_date: '2016-11-10', poster_path: '/arrival.jpg', backdrop_path: '/arrival-bg.jpg', overview: 'Linguist' });
      }
      if (u.pathname === '/3/movie/999999') {
        return new Response(JSON.stringify({ status_message: 'Not found' }), { status: 404 });
      }
      if (u.pathname === '/3/search/movie' && (u.searchParams.get('query') ?? '').toLowerCase().includes('dune')) {
        return Response.json({ results: [{ id: 438631, title: 'Dune', release_date: '2021-09-15', popularity: 90, vote_count: 10000 }] });
      }
      if (u.pathname === '/3/movie/438631') {
        return Response.json({ id: 438631, title: 'Dune', release_date: '2021-09-15', poster_path: '/dune.jpg', backdrop_path: '/dune-bg.jpg', overview: 'Spice' });
      }
      if (u.pathname === '/3/find/371980' && u.searchParams.get('external_source') === 'tvdb_id') {
        return Response.json({ movie_results: [], tv_results: [{ id: 95396, name: 'Severance' }] });
      }
      if (u.pathname === '/3/tv/95396') {
        return Response.json({ id: 95396, name: 'Severance', first_air_date: '2022-02-18', poster_path: '/severance.jpg', backdrop_path: '/sev-bg.jpg', overview: 'Macrodata' });
      }
      return Response.json({ results: [] });
    },
  });

  const app = buildApp({ db, tmdb });
  try {
    // Movies page immediately returns hydrated posters for BOTH valid TMDB ID and recovered 404 TMDB ID!
    const moviesPage = (await app.inject({ url: '/api/library/page?type=movie' })).json();
    const arrival = moviesPage.items.find((i: { id: string }) => i.id === m1!.id);
    const dune = moviesPage.items.find((i: { id: string }) => i.id === m2!.id);
    assert.equal(arrival?.posterPath, '/arrival.jpg');
    assert.equal(arrival?.backdropPath, '/arrival-bg.jpg');
    assert.equal(dune?.posterPath, '/dune.jpg');

    // Queued refresh-metadata job for Arrival was marked done so the worker won't redo it
    const jobState = (await db.query(`select status from job where dedupe_key = $1`, [`refresh-metadata:${m1!.id}`])).rows[0]?.status;
    assert.equal(jobState, 'done');

    // TV page immediately resolves TVDB-only Sonarr show to TMDB and returns its poster!
    const tvPage = (await app.inject({ url: '/api/library/page?type=tv' })).json();
    assert.equal(tvPage.items[0]?.posterPath, '/severance.jpg');
    assert.equal(tvPage.items[0]?.tmdbId, 95396);

    // Music album and artist immediately get Cover Art Archive cover art even without work.metadata.poster_path!
    const albumPage = (await app.inject({ url: '/api/library/page?type=music&kind=album' })).json();
    assert.equal(albumPage.items[0]?.posterPath, 'https://coverartarchive.org/release-group/b1392450-e666-3926-a536-22c65f834433/front-500');
    const artistPage = (await app.inject({ url: '/api/library/page?type=music&kind=artist' })).json();
    assert.equal(artistPage.items[0]?.posterPath, 'https://coverartarchive.org/release-group/b1392450-e666-3926-a536-22c65f834433/front-500');
  } finally {
    await app.close();
  }
});

test('Large-library batch hydration & backfill: 1-call titlesBatch covers posters+ratings, hydrates poster-only works, pauses on 429, and /api/title falls back to local source_record', { skip }, async () => {
  await db.query(`delete from file; delete from unit; delete from external_id; delete from source_record; delete from api_cache; delete from job; delete from work`);

  // 1. Movie with ONLY an imported poster_path in work.metadata (no source_record yet -> missing ratings & certification!)
  const { rows: [m1] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, metadata) values ('movie', 'Arrival', 2016, now(), '{"poster_path":"/imported-arrival.jpg"}') returning id`,
  );
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '329865', $1)`, [m1!.id]);

  // 2. Movie missing both poster_path and source_record, with a failed rate-limited refresh-metadata job
  const { rows: [m2] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at) values ('movie', 'Interstellar', 2014, now() - interval '1 minute') returning id`,
  );
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', '157336', $1)`, [m2!.id]);
  await db.query(`insert into job (kind, payload, dedupe_key, status, attempts, error) values ('refresh-metadata', $1, $2, 'failed', 5, 'HTTP 429')`, [{ workId: m2!.id }, `refresh-metadata:${m2!.id}`]);

  // 3. TV show missing everything (cold miss on cacheOnly, hydrated on live batch)
  const { rows: [s1] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at) values ('series', 'Severance', 2022, now() - interval '2 minutes') returning id`,
  );
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'tv', '95396', $1)`, [s1!.id]);

  const batchCalls: { cacheOnly?: boolean; count: number }[] = [];
  let titleFail = false;
  const aggFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/titles/batch') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { items: { kind: string; id: number }[]; cacheOnly?: boolean };
      batchCalls.push({ cacheOnly: body.cacheOnly, count: body.items.length });
      const items: Record<string, unknown> = {};
      for (const it of body.items) {
        const k = `${it.kind}:${it.id}`;
        if (k === 'movie:329865') {
          items[k] = {
            id: 329865, title: 'Arrival', release_date: '2016-11-10', poster_path: '/arrival.jpg', backdrop_path: '/arrival-bg.jpg',
            vote_average: 7.9, vote_count: 17000, genres: [{ id: 878, name: 'Science Fiction' }],
            release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] },
            muse: { scores: { imdb: 7.9, rottenTomatoes: 94, metacritic: 81 } },
          };
        } else if (k === 'movie:157336') {
          items[k] = {
            id: 157336, title: 'Interstellar', release_date: '2014-11-05', poster_path: '/interstellar.jpg', backdrop_path: '/inter-bg.jpg',
            vote_average: 8.4, vote_count: 35000, genres: [{ id: 878, name: 'Science Fiction' }],
            release_dates: { results: [{ iso_3166_1: 'US', release_dates: [{ certification: 'PG-13' }] }] },
            muse: { scores: { imdb: 8.7, rottenTomatoes: 73, metacritic: 74 } },
          };
        } else if (k === 'tv:95396' && !body.cacheOnly) {
          items[k] = {
            id: 95396, name: 'Severance', first_air_date: '2022-02-18', poster_path: '/severance.jpg', backdrop_path: '/sev-bg.jpg',
            vote_average: 8.4, vote_count: 1500, genres: [{ id: 18, name: 'Drama' }],
            content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-MA' }] },
            muse: { scores: { imdb: 8.7, rottenTomatoes: 97 } },
          };
        } else {
          items[k] = null;
        }
      }
      return new Response(JSON.stringify({ requested: body.items.length, hydrated: Object.values(items).filter(Boolean).length, cacheHits: Object.values(items).filter(Boolean).length, items }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' },
      });
    }
    if (u.pathname.startsWith('/v1/title/') && titleFail) {
      return new Response('rate limited', { status: 429, headers: { 'x-muse-aggregator': '1', 'retry-after': '30' } });
    }
    return new Response(JSON.stringify({ message: 'Not found' }), { status: 404, headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' } });
  }) as typeof fetch;

  const { aggregator } = await import('@muse/cache');
  const { backfillMetadata } = await import('../src/library.ts');
  const { clearMetadataCooldown, runOne } = await import('../src/jobs.ts');
  const agg = aggregator('https://agg.test', { token: 'tok', fetch: aggFetch });
  const tmdb = new Tmdb({ apiKey: 'none', fetch: agg.tmdbFetch(aggFetch, { hasDirectKey: false }) });

  const app = buildApp({ db, tmdb, hasDirectTmdbKey: false, aggregator: agg, fetch: aggFetch });
  try {
    // 1. Opening /api/library/page?type=movie hydrates BOTH Arrival (which already had a poster_path but no ratings!) and Interstellar in 1 cacheOnly batch call!
    const page = (await app.inject({ url: '/api/library/page?type=movie' })).json();
    assert.equal(batchCalls[0]?.cacheOnly, true);
    assert.equal(batchCalls[0]?.count, 2);
    const arrival = page.items.find((i: { id: string }) => i.id === m1!.id);
    const inter = page.items.find((i: { id: string }) => i.id === m2!.id);
    assert.equal(arrival?.posterPath, '/arrival.jpg');
    assert.equal(arrival?.rating, 7.9);
    assert.equal(arrival?.contentRating, 'PG-13');
    assert.deepEqual(arrival?.scores, { imdb: 7.9, rottenTomatoes: 94, metacritic: 81 });
    assert.equal(inter?.posterPath, '/interstellar.jpg');
    assert.equal(inter?.rating, 8.4);
    assert.equal(inter?.contentRating, 'PG-13');
    // Previously failed refresh-metadata job for Interstellar was marked done!
    const m2Job = (await db.query(`select status from job where dedupe_key = $1`, [`refresh-metadata:${m2!.id}`])).rows[0]?.status;
    assert.equal(m2Job, 'done');

    // 2. backfillMetadata sweeps remaining TV show (cacheOnly miss -> live batch hit) with poster, rating, TV-MA certification & IMDb/RT scores!
    const bf = await backfillMetadata(db, tmdb, agg, { cachePauseMs: 0, livePauseMs: 0, reschedule: false });
    assert.equal(bf.liveHydrated, 1);
    assert.equal(bf.remaining, 0);
    const tvPage = (await app.inject({ url: '/api/library/page?type=tv' })).json();
    assert.equal(tvPage.items[0]?.posterPath, '/severance.jpg');
    assert.equal(tvPage.items[0]?.rating, 8.4);
    assert.equal(tvPage.items[0]?.contentRating, 'TV-MA');
    assert.deepEqual(tvPage.items[0]?.scores, { imdb: 8.7, rottenTomatoes: 97 });

    // 3. Even when the aggregator returns 429 on /v1/title/movie/329865, /api/title/movie/329865 falls back to local source_record!
    titleFail = true;
    const titleRes = await app.inject({ url: '/api/title/movie/329865' });
    assert.equal(titleRes.statusCode, 200);
    assert.equal(titleRes.json().poster_path, '/arrival.jpg');
    assert.equal(titleRes.json().muse.scores.imdb, 7.9);

    // 4. Rate-limit-safe job queue: HTTP 429 on refresh-metadata does NOT burn attempts and pauses competing metadata jobs while urgent jobs still run.
    await db.query(`delete from job`);
    await db.query(`insert into job (kind, payload, dedupe_key, priority) values ('refresh-metadata', $1, 'rl-meta-1', -5)`, [{ workId: m1!.id }]);
    await db.query(`insert into job (kind, payload, dedupe_key, priority) values ('refresh-metadata', $1, 'rl-meta-2', -5)`, [{ workId: m2!.id }]);
    await db.query(`insert into job (kind, payload, dedupe_key, priority) values ('check-queue', '{}', 'rl-urgent', 10)`);
    let metaCalls = 0;
    let urgentRan = 0;
    const handlers = {
      'refresh-metadata': async () => {
        metaCalls++;
        throw new HttpError(429, 'https://api.themoviedb.org/3/movie/329865', 'rate limited', 30);
      },
      'check-queue': async () => { urgentRan++; },
    };
    // First run picks check-queue (higher priority), then hits 429 on rl-meta-1
    await runOne(db, handlers);
    assert.equal(urgentRan, 1);
    await runOne(db, handlers);
    assert.equal(metaCalls, 1);
    const meta1 = (await db.query(`select status, attempts from job where dedupe_key = 'rl-meta-1'`)).rows[0];
    assert.equal(meta1?.status, 'queued', 'rate-limited metadata job stays queued');
    assert.equal(meta1?.attempts, 0, 'rate-limited metadata job does not burn attempts');
    // Competing metadata job rl-meta-2 is paused during cooldown, while a new urgent job still runs immediately!
    assert.equal(await runOne(db, handlers), false, 'second metadata job paused during cooldown');
    await db.query(`insert into job (kind, payload, dedupe_key, priority) values ('check-queue', '{}', 'rl-urgent-2', 10)`);
    assert.equal(await runOne(db, handlers), true, 'urgent job still runs during metadata cooldown');
    assert.equal(urgentRan, 2);
  } finally {
    clearMetadataCooldown(db);
    await app.close();
  }
});

test('GET /api/works/:id hydrates TV seasons & episodes on demand and maps existing files instead of showing 0 of 0 episodes', { skip }, async () => {
  await db.query(`delete from file; delete from unit; delete from external_id; delete from source_record; delete from job; delete from work`);

  const { rows: [show] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored) values ('series', 'Percy Jackson and the Olympians', 2023, now(), false) returning id`,
  );
  await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'tv', '103540', $1)`, [show!.id]);
  await db.query(
    `insert into source_record (provider, namespace, value, payload) values ('tmdb', 'tv', '103540', $1)`,
    [{ id: 103540, name: 'Percy Jackson and the Olympians', poster_path: '/pj.jpg', vote_average: 7.3 }],
  );
  await db.query(
    `insert into file (work_id, path, size, facts) values ($1, '/tv/Percy Jackson/S01E01.mkv', 1000, '{"season":1,"episodes":[1],"resolution":"1080p"}')`,
    [show!.id],
  );
  await db.query(
    `insert into job (kind, payload, dedupe_key, priority, status) values ('sync-episodes', $1, $2, -11, 'queued')`,
    [{ workId: show!.id }, `sync-episodes:${show!.id}`],
  );

  const tmdb = new Tmdb({
    apiKey: 'test-key',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/3/tv/103540') {
        return Response.json({ id: 103540, name: 'Percy Jackson and the Olympians', seasons: [{ season_number: 1, name: 'Season 1', air_date: '2023-12-19', poster_path: '/s1.jpg' }] });
      }
      if (u.pathname === '/3/tv/103540/season/1') {
        return Response.json({
          season_number: 1,
          name: 'Season 1',
          air_date: '2023-12-19',
          poster_path: '/s1.jpg',
          episodes: [
            { id: 5001, season_number: 1, episode_number: 1, name: 'I Accidentally Vaporize My Pre-Algebra Teacher', air_date: '2023-12-19', overview: 'Ep 1' },
            { id: 5002, season_number: 1, episode_number: 2, name: 'I Become Supreme Lord of the Bathroom', air_date: '2023-12-19', overview: 'Ep 2' },
          ],
        });
      }
      return Response.json({});
    },
  });

  const app = buildApp({ db, tmdb });
  try {
    const res = (await app.inject({ url: `/api/works/${show!.id}` })).json();
    assert.equal(res.seasons.length, 1);
    assert.equal(res.seasons[0].episodes.length, 2);
    assert.equal(res.seasons[0].episodes[0].hasFile, true, 'existing S01E01 file mapped to episode 1 immediately');
    assert.equal(res.entry.episodes.have, 1);
    assert.equal(res.entry.episodes.total, 2);
    const jobStatus = (await db.query(`select status from job where dedupe_key = $1`, [`sync-episodes:${show!.id}`])).rows[0]?.status;
    assert.equal(jobStatus, 'done', 'queued sync-episodes job marked done after inline hydration');
  } finally {
    await app.close();
  }
});

test('Deletion-storm guards prevent false "TMDB removed" alerts on proxy 404s, 429 rematches & canary failures; backfillMetadata & bulk rematch self-heal falsely deleted movies', { skip }, async () => {
  await db.query(`delete from attention; delete from file; delete from unit; delete from external_id; delete from source_record; delete from api_cache; delete from job; delete from work`);

  const { aggregator } = await import('@muse/cache');
  const { clearMetadataCooldown } = await import('../src/jobs.ts');
  const { backfillMetadata, resetDeletionGuard, saveTmdbRecord } = await import('../src/library.ts');
  const { coreHandlers } = await import('../src/worker.ts');
  resetDeletionGuard(db);
  clearMetadataCooldown(db);

  // Helper to seed a movie
  const addMovie = async (title: string, year: number, tmdbId: string, status: 'current' | 'deleted' = 'current') => {
    const { rows: [w] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at) values ('movie', $1, $2, now()) returning id`,
      [title, year],
    );
    await db.query(
      `insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', $1, $2, $3)`,
      [tmdbId, w!.id, status],
    );
    return w!.id;
  };

  // 1. Proxy HTML 404 must NEVER mark a movie deleted or raise "TMDB removed ..."
  const mHtml = await addMovie('Fight Club', 1999, '550');
  const htmlTmdb = new Tmdb({
    apiKey: 'k',
    fetch: async () => new Response('<html>404 Not Found</html>', { status: 404, headers: { 'content-type': 'text/html' } }),
  });
  const htmlHandlers = coreHandlers(db, htmlTmdb);
  await assert.rejects(() => htmlHandlers['refresh-metadata']!({ workId: mHtml }));
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mHtml])).rows[0]?.status, 'current');
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'metadata-deleted'`)).rows[0].n, 0);

  // 2. Rate-limited rematch after a 404 must propagate 429 and NEVER mutate external_id to deleted or raise an alert
  const mRate = await addMovie('The Matrix', 1999, '603');
  const rateTmdb = new Tmdb({
    apiKey: 'k',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname === '/3/movie/603') {
        return new Response(JSON.stringify({ status_code: 34, status_message: 'The resource you requested could not be found.' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
    },
  });
  resetDeletionGuard(db);
  const rateHandlers = coreHandlers(db, rateTmdb);
  await assert.rejects(() => rateHandlers['refresh-metadata']!({ workId: mRate }), (e: unknown) => e instanceof HttpError && e.status === 429);
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mRate])).rows[0]?.status, 'current', 'ID stays current when rematch is rate limited');
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'metadata-deleted'`)).rows[0].n, 0);
  clearMetadataCooldown(db);

  // 3. Deletion-storm canary breaker: 3 consecutive movie 404s when canary movie/550 also 404s stops deleting works!
  const mStorm1 = await addMovie('Storm One', 2020, '880001');
  const mStorm2 = await addMovie('Storm Two', 2020, '880002');
  const mStorm3 = await addMovie('Storm Three', 2020, '880003');
  const stormTmdb = new Tmdb({
    apiKey: 'k',
    fetch: async (input) => {
      const u = new URL(String(input));
      if (u.pathname.startsWith('/3/movie/')) {
        return new Response(JSON.stringify({ status_code: 34, status_message: 'Not found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return Response.json({ results: [] });
    },
  });
  resetDeletionGuard(db);
  const stormHandlers = coreHandlers(db, stormTmdb);
  await stormHandlers['refresh-metadata']!({ workId: mStorm1 });
  await stormHandlers['refresh-metadata']!({ workId: mStorm2 });
  // On the 3rd consecutive 404, canary movie/550 fails -> breaker trips and throws transient 503 without deleting Storm Three!
  await assert.rejects(() => stormHandlers['refresh-metadata']!({ workId: mStorm3 }), (e: { statusCode?: number }) => e.statusCode === 503);
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mStorm3])).rows[0]?.status, 'current', 'breaker prevented 3rd movie from being marked deleted');
  clearMetadataCooldown(db);
  resetDeletionGuard(db);

  // 4. applyChanges skips a mass burst of >50 upstream delete events in a single feed batch
  const mFeed = await addMovie('Feed Safe', 2021, '770001');
  const burst = Array.from({ length: 55 }, (_, i) => ({
    kind: 'deleted' as const,
    provider: 'tmdb',
    namespace: 'movie',
    value: i === 0 ? '770001' : String(770002 + i),
    at: 0,
  }));
  await applyChanges(db, burst);
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mFeed])).rows[0]?.status, 'current');

  // 5. Self-healing recovery: falsely deleted movies with open "TMDB removed ..." alerts are restored in batches
  //    using the live aggregator array `titlesBatch` shape, keeping existing rich source_record fields intact!
  await db.query(`delete from attention`);
  const mHeal1 = await addMovie('Forrest Gump', 1994, '13', 'deleted');
  const mHeal2 = await addMovie('Pulp Fiction', 1994, '680', 'deleted');
  await saveTmdbRecord(db, 'movie', {
    id: 13,
    title: 'Forrest Gump',
    genres: [{ id: 18, name: 'Drama' }],
    muse: { scores: { imdb: 8.8 } },
  } as Parameters<typeof saveTmdbRecord>[2]);
  await raise(db, {
    kind: 'metadata-deleted',
    workId: mHeal1,
    title: 'TMDB removed Forrest Gump (1994)',
    detail: 'Your files are safe.',
    actions: [{ label: 'Find a new match', action: 'rematch', payload: { workId: mHeal1 } }],
    dedupeKey: 'deleted:tmdb:movie:13',
  });
  await raise(db, {
    kind: 'metadata-deleted',
    workId: mHeal2,
    title: 'TMDB removed Pulp Fiction (1994)',
    detail: 'Your files are safe.',
    actions: [{ label: 'Find a new match', action: 'rematch', payload: { workId: mHeal2 } }],
    dedupeKey: 'deleted:tmdb:movie:680',
  });

  const healAggFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/v1/titles/batch') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { items: { kind: string; id: number }[] };
      const arr: Record<string, unknown>[] = [];
      for (const it of body.items) {
        if (it.kind === 'movie' && it.id === 13) {
          arr.push({ kind: 'movie', id: 13, title: 'Forrest Gump', release_date: '1994-07-06', poster_path: '/fg.jpg', vote_average: 8.5 });
        } else if (it.kind === 'movie' && it.id === 680) {
          arr.push({ kind: 'movie', id: 680, title: 'Pulp Fiction', release_date: '1994-10-14', poster_path: '/pf.jpg', vote_average: 8.5 });
        }
      }
      return new Response(JSON.stringify({ requested: body.items.length, hydrated: arr.length, cacheHits: arr.length, items: arr }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' },
      });
    }
    return new Response(JSON.stringify({ error: 'Not found on TMDB' }), { status: 404, headers: { 'content-type': 'application/json', 'x-muse-aggregator': '1' } });
  }) as typeof fetch;

  const healAgg = aggregator('https://agg.test', { token: 'tok', fetch: healAggFetch });
  const bf = await backfillMetadata(db, undefined, healAgg, { maxCacheBatches: 0, maxLiveBatches: 0, maxDirect: 0, cachePauseMs: 0, reschedule: false });
  assert.equal(bf.reverified, 2, 'backfillMetadata self-healed both falsely deleted movies in 1 batch call');
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mHeal1])).rows[0]?.status, 'current');
  assert.equal((await db.query(`select status from external_id where work_id = $1`, [mHeal2])).rows[0]?.status, 'current');
  assert.equal((await db.query(`select count(*)::int as n from attention where kind = 'metadata-deleted' and resolved_at is null`)).rows[0].n, 0, 'false metadata-deleted alerts automatically resolved');
  const fgPayload = (await db.query<{ payload: { poster_path?: string; genres?: unknown[]; muse?: { scores?: { imdb?: number } } } }>(
    `select payload from source_record where provider = 'tmdb' and namespace = 'movie' and value = '13'`,
  )).rows[0]?.payload;
  assert.equal(fgPayload?.poster_path, '/fg.jpg', 'poster_path hydrated from live array batch response');
  assert.equal(fgPayload?.muse?.scores?.imdb, 8.8, 'existing rich source_record fields preserved on merge');
  clearMetadataCooldown(db);
  resetDeletionGuard(db);
});

test('music metadata jobs pause cleanly on 503 without blocking video jobs, and unmonitored TV shows do not auto-enqueue sync-episodes', { skip }, async () => {
  const {
    clearMetadataCooldown,
    clearMusicMetadataCooldown,
    enqueue,
    musicMetadataCooldownRemainingMs,
    runOne,
  } = await import('../src/jobs.ts');
  const { applyTitleDetails, upsertWork } = await import('../src/library.ts');
  const { HttpError } = await import('@muse/metadata');

  clearMetadataCooldown(db);
  clearMusicMetadataCooldown(db);
  await db.query(`delete from job`);

  await enqueue(db, 'identify-artist', { workId: 'artist-1' }, { dedupeKey: 'identify-artist:1' });
  await enqueue(db, 'identify-artist', { workId: 'artist-2' }, { dedupeKey: 'identify-artist:2' });
  await enqueue(db, 'refresh-metadata', { workId: 'movie-1' }, { dedupeKey: 'refresh-metadata:1' });

  let videoRan = 0;
  let musicAttempts = 0;
  const handlers = {
    'identify-artist': async () => {
      musicAttempts++;
      throw new HttpError(503, 'https://musicbrainz.org/ws/2/artist?query=Ciara', '{"error":"busy"}', 60);
    },
    'refresh-metadata': async () => {
      videoRan++;
    },
  };

  // First run picks higher-priority refresh-metadata (-5) before identify-artist (-10).
  assert.equal(await runOne(db, handlers), true);
  assert.equal(videoRan, 1);

  // Next run hits identify-artist 503 -> sets music cooldown, re-queues without burning attempts!
  assert.equal(await runOne(db, handlers), true);
  assert.equal(musicAttempts, 1);
  assert.ok(musicMetadataCooldownRemainingMs(db) > 0, 'music metadata cooldown should be active after 503');
  const { rows: artistJobs } = await db.query<{ status: string; attempts: number }>(
    `select status, attempts from job where kind = 'identify-artist' order by dedupe_key`,
  );
  assert.deepEqual(artistJobs, [{ status: 'queued', attempts: 0 }, { status: 'queued', attempts: 0 }]);

  // While music cooldown is active, artist-2 is paused, while a new video job still runs immediately!
  await enqueue(db, 'refresh-metadata', { workId: 'movie-2' }, { dedupeKey: 'refresh-metadata:2' });
  assert.equal(await runOne(db, handlers), true);
  assert.equal(videoRan, 2, 'music cooldown must not pause video metadata jobs');
  assert.equal(await runOne(db, handlers), false, 'remaining identify-artist jobs stay paused during music cooldown');

  clearMusicMetadataCooldown(db);

  // Unmonitored TV show without local files must NOT auto-enqueue sync-episodes; monitored TV show MUST.
  const unmon = await upsertWork(db, {
    kind: 'series',
    title: 'Catalog Show',
    aliases: [{ provider: 'tmdb', namespace: 'tv', value: '991001' }],
    monitored: false,
  });
  const mon = await upsertWork(db, {
    kind: 'series',
    title: 'Tracked Show',
    aliases: [{ provider: 'tmdb', namespace: 'tv', value: '991002' }],
    monitored: true,
  });
  await applyTitleDetails(db, unmon.id, 'tv', { id: 991001, name: 'Catalog Show', poster_path: '/u.jpg' });
  await applyTitleDetails(db, mon.id, 'tv', { id: 991002, name: 'Tracked Show', poster_path: '/m.jpg' });
  const { rows: epJobs } = await db.query<{ dedupe_key: string }>(
    `select dedupe_key from job where kind = 'sync-episodes' and dedupe_key in ($1, $2)`,
    [`sync-episodes:${unmon.id}`, `sync-episodes:${mon.id}`],
  );
  assert.deepEqual(epJobs.map((r) => r.dedupe_key), [`sync-episodes:${mon.id}`]);
});
