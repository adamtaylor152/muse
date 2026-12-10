// Track 3: In-app music scrobbling (play_event -> play_history -> Music Stats & ListenBrainz)
// and auto-scheduled Smart Mix playlist sync settings & worker job.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { setSetting } from '../src/jobs.ts';
import { runScheduledSmartMixSync, syncListenBrainzScrobbles } from '../src/music-power.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;

before(async () => {
  if (url) ({ db, drop } = await testDb('track3_player_polish'));
});
after(async () => {
  if (url) await drop();
});

test('POST /api/music/scrobble-play records in-app full-track plays into play_history, Music Stats, History & ListenBrainz', { skip }, async () => {
  const app = buildApp({ db });

  // Create a local album + track + owned FLAC file
  const { rows: [album] } = await db.query<{ id: string }>(
    `insert into work (kind, title, year, added_at, monitored, status, metadata)
     values ('album', 'In Rainbows', 2007, now(), true, 'active', $1::jsonb) returning id`,
    [JSON.stringify({ artistName: 'Radiohead' })],
  );
  const { rows: [unit] } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, numbering, metadata)
     values ($1, 'track', 'Weird Fishes/Arpeggi', '{"disc":1,"track":4}'::jsonb, '{"lengthMs":318000,"recordingMbid":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"}'::jsonb) returning id`,
    [album!.id],
  );
  const { rows: [file] } = await db.query<{ id: string }>(
    `insert into file (work_id, unit_ids, path, size, facts)
     values ($1, array[$2::uuid], '/music/Radiohead/In Rainbows/04 Weird Fishes.flac', 34000000, '{"lossless":true}'::jsonb) returning id`,
    [album!.id, unit!.id],
  );

  // 1. Too-short play is ignored cleanly
  const shortRes = await app.inject({
    method: 'POST',
    url: '/api/music/scrobble-play',
    payload: { fileId: file!.id, listenedMs: 4000, durationMs: 318000 },
  });
  assert.equal(shortRes.statusCode, 200);
  assert.equal(shortRes.json().recorded, false);

  // 2. Completed / >=30s play records into play_event & refreshes play_history concurrently
  const okRes = await app.inject({
    method: 'POST',
    url: '/api/music/scrobble-play',
    payload: { fileId: file!.id, listenedMs: 185000, durationMs: 318000 },
  });
  assert.equal(okRes.statusCode, 200);
  const body = okRes.json();
  assert.equal(body.recorded, true);
  assert.equal(body.title, 'Weird Fishes/Arpeggi');
  assert.equal(body.artistName, 'Radiohead');
  assert.equal(body.albumTitle, 'In Rainbows');

  // 3. Surfaces immediately in Music Stats and History
  const stats = (await app.inject({ url: '/api/stats/music?days=30' })).json();
  assert.equal(stats.listening.plays, 1);
  assert.equal(stats.topArtists[0].name, 'Radiohead');
  assert.equal(stats.topTracks[0].title, 'Weird Fishes/Arpeggi');

  const hist = (await app.inject({ url: '/api/history?type=track' })).json();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].source, 'muse_player');
  assert.equal(hist[0].serverId, null);
  assert.equal(hist[0].complete, true);

  // 4. ListenBrainz scrobbling picks up muse_player plays even for a user without Plex/Jellyfin linked
  const { rows: [user] } = await db.query<{ id: string }>(
    `insert into app_user (username, roles) values ('listener', array['admin']) returning id`,
  );
  await db.query(
    `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, work_id, unit_id, state, position_ms, duration_ms, watched_ms, decision, player, source)
     values (null, 'muse:lb-test-1', $1, $2, 'listener', 'track', 'Weird Fishes/Arpeggi', 'Radiohead', 'In Rainbows', $3, $4, 'stopped', 180000, 318000, 180000, 'direct play', '{}'::jsonb, 'muse_player')`,
    [`file:${file!.id}`, `muse:${user!.id}`, album!.id, unit!.id],
  );
  await db.query(`refresh materialized view concurrently play_history`);
  await setSetting(db, `listenbrainz:${user!.id}`, { username: 'listener', token: 'lb-secret-tok', scrobble: true });

  const lbSubmitted: unknown[] = [];
  const fakeLbFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    lbSubmitted.push(JSON.parse(String(init?.body ?? '{}')));
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const lbRes = await syncListenBrainzScrobbles(db, fakeLbFetch, user!.id);
  assert.equal(lbRes.users, 1);
  assert.equal(lbRes.scrobbled, 1);
  assert.equal(lbRes.errors, 0);
  assert.equal(lbSubmitted.length, 1);

  await db.query(`delete from app_user where id = $1`, [user!.id]);
  await app.close();
});

test('GET/PUT /api/settings/music-mixes and runScheduledSmartMixSync honor enabled toggle, slugs & cadence', { skip }, async () => {
  const app = buildApp({ db });

  // Defaults
  const def = (await app.inject({ url: '/api/settings/music-mixes' })).json();
  assert.equal(def.enabled, false);
  assert.equal(def.everyHours, 24);
  assert.equal(def.slugs.length, 4);

  // Disabled => scheduled sync does not run
  const skipped = await runScheduledSmartMixSync(db);
  assert.equal(skipped.ran, false);

  // Enable weekly sync for two mixes
  const updated = (await app.inject({
    method: 'PUT',
    url: '/api/settings/music-mixes',
    payload: { enabled: true, slugs: ['new-arrivals', 'lossless-showcase'], everyHours: 168 },
  })).json();
  assert.equal(updated.enabled, true);
  assert.equal(updated.everyHours, 168);
  assert.deepEqual(updated.slugs, ['new-arrivals', 'lossless-showcase']);

  // First scheduled run executes & stamps lastRunAt
  const first = await runScheduledSmartMixSync(db);
  assert.equal(first.ran, true);

  // Immediate second scheduled run respects cadence and skips
  const second = await runScheduledSmartMixSync(db);
  assert.equal(second.ran, false);

  // Manual sync-all endpoint forces execution immediately
  const forced = (await app.inject({ method: 'POST', url: '/api/music/mixes/sync-all' })).json();
  assert.equal(forced.ran, true);

  const afterCfg = (await app.inject({ url: '/api/settings/music-mixes' })).json();
  assert.ok(afterCfg.lastRunAt);
  assert.ok(afterCfg.lastSummary);

  await app.close();
});
