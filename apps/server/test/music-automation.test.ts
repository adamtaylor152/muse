import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import type { Aggregator } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { setSetting } from '../src/jobs.ts';
import { migrate } from '../src/migrate.ts';
import { matchesConcertLocation, rankDuplicateAudioFiles } from '../src/music-automation.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

test('matchesConcertLocation & rankDuplicateAudioFiles preserve highest-fidelity copies', () => {
  assert.equal(matchesConcertLocation({ city: 'Austin', address: 'Austin, TX, US', venue: 'Moody Center' }, { city: 'austin', country: 'US' }), true);
  assert.equal(matchesConcertLocation({ city: 'London', address: 'London, GB', venue: 'O2' }, { city: 'Austin', country: '' }), false);
  assert.equal(matchesConcertLocation({ city: 'Tokyo', address: 'Tokyo, JP', venue: 'Budokan' }, { city: '', country: '' }), true);

  const ranked = rankDuplicateAudioFiles([
    { fileId: 'f-mp3', workId: 'w1', workTitle: 'Album', artistName: 'Artist', rootPath: null, path: '/m/01.mp3', size: 8_000_000, musicFormat: 'mp3', bitDepth: null, sampleRateKhz: null, bitrateKbps: 192, unitIds: ['u1'], unitTitle: 'Track 1', createdAt: '2026-01-01' },
    { fileId: 'f-hires', workId: 'w1', workTitle: 'Album', artistName: 'Artist', rootPath: null, path: '/m/01-hires.flac', size: 65_000_000, musicFormat: 'flac', bitDepth: 24, sampleRateKhz: 96, bitrateKbps: 2800, unitIds: ['u1'], unitTitle: 'Track 1', createdAt: '2026-01-03' },
    { fileId: 'f-cd', workId: 'w1', workTitle: 'Album', artistName: 'Artist', rootPath: null, path: '/m/01-cd.flac', size: 32_000_000, musicFormat: 'flac', bitDepth: 16, sampleRateKhz: 44.1, bitrateKbps: 900, unitIds: ['u1'], unitTitle: 'Track 1', createdAt: '2026-01-02' },
  ]);
  assert.deepEqual(ranked.map((r) => r.fileId), ['f-hires', 'f-cd', 'f-mp3']);
  assert.equal(ranked[0]?.qualityLabel, 'Hi-Res 24/96 FLAC');
});

test('Concert alerts, ListenBrainz Weekly auto-import, and Smart Duplicate Deduplicator work end-to-end', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_mauto_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const musicDir = mkdtempSync(join(tmpdir(), 'muse-dedupe-'));
  const recycleDir = mkdtempSync(join(tmpdir(), 'muse-recycle-'));

  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    const { rows: [admin] } = await db.query<{ id: string }>(
      `insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2) returning id`,
      [pw, hashToken('key-admin')],
    );
    await setSetting(db, 'recycle', { path: recycleDir, retentionDays: 7 });
    await setSetting(db, `listenbrainz:${admin!.id}`, { username: 'adam_lb', token: 'lb-tok' });

    // Seed a library artist for concert alerts
    const artistMbid = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
    const { rows: [artistWork] } = await db.query<{ id: string }>(
      `insert into work (kind, title, added_at, status) values ('artist', 'Radiohead', now(), 'active') returning id`,
    );
    await db.query(
      `insert into external_id (work_id, provider, namespace, value, status) values ($1, 'musicbrainz', 'artist', $2, 'current')`,
      [artistWork!.id, artistMbid],
    );

    // Seed duplicate audio files on disk (1 Hi-Res FLAC + 1 MP3 192 for the same track)
    const { rows: [root] } = await db.query<{ id: string }>(
      `insert into root_folder (kind, path) values ('music', $1) returning id`,
      [musicDir],
    );
    const { rows: [albumWork] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, status, root_folder_id, metadata)
       values ('album', 'In Rainbows', 2007, now(), 'active', $1, '{"artistName":"Radiohead"}'::jsonb) returning id`,
      [root!.id],
    );
    const { rows: [unit] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering) values ($1, 'track', '15 Step', '{"disc":1,"track":1}'::jsonb) returning id`,
      [albumWork!.id],
    );
    const flacPath = join(musicDir, '01 15 Step.flac');
    const mp3Path = join(musicDir, '01 15 Step.mp3');
    writeFileSync(flacPath, Buffer.alloc(4096, 1));
    writeFileSync(mp3Path, Buffer.alloc(1024, 2));

    const { rows: [flacRow] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], $3, 4096, '{"mediaInfo":{"musicFormat":"flac","audioBitDepth":24,"audioSampleRateKhz":96}}'::jsonb) returning id`,
      [albumWork!.id, unit!.id, flacPath],
    );
    const { rows: [mp3Row] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], $3, 1024, '{"mediaInfo":{"musicFormat":"mp3","bitrateKbps":192}}'::jsonb) returning id`,
      [albumWork!.id, unit!.id, mp3Path],
    );

    const fakeAgg = {
      url: 'https://api.ajtaylor.net',
      artistEvents: async () => ({
        artistMbid,
        upcomingCount: 2,
        upcoming: [
          { mbid: 'ev-1', name: 'Radiohead Live in Austin', type: 'Concert', date: '2027-05-12', endDate: null, time: '20:00', cancelled: false, venue: 'Moody Center', address: 'Austin, TX, US', city: 'Austin', coordinates: null, upcoming: true },
          { mbid: 'ev-2', name: 'Radiohead Live in Berlin', type: 'Concert', date: '2027-06-01', endDate: null, time: '20:00', cancelled: false, venue: 'Mercedes-Benz Arena', address: 'Berlin, DE', city: 'Berlin', coordinates: null, upcoming: true },
        ],
        past: [],
      }),
      musicFetch: (base: typeof fetch) => base,
    } as unknown as Aggregator;

    const fakeFetch: typeof fetch = async (input) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href.includes('/playlists/createdfor')) {
        return new Response(JSON.stringify({
          playlists: [
            { playlist: { identifier: 'https://listenbrainz.org/playlist/11111111-1111-1111-1111-111111111111', title: 'Weekly Exploration for adam_lb, week of 2026-12-07' } },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (href.includes('/1/playlist/11111111-1111-1111-1111-111111111111')) {
        return new Response(JSON.stringify({
          playlist: {
            identifier: 'https://listenbrainz.org/playlist/11111111-1111-1111-1111-111111111111',
            title: 'Weekly Exploration for adam_lb, week of 2026-12-07',
            track: [
              { title: 'Weird Fishes', creator: 'Radiohead', album: 'In Rainbows', duration: 318000, identifier: ['https://musicbrainz.org/recording/22222222-2222-2222-2222-222222222222'] },
              { title: 'Everything In Its Right Place', creator: 'Radiohead', album: 'Kid A', duration: 251000, identifier: [] },
            ],
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const app = await buildApp({ db, aggregator: fakeAgg, fetch: fakeFetch });

    // 1. Configure Concert Alerts for Austin, US and check now (matches 1 of 2; second check deduplicates to 0).
    const putConcert = await app.inject({
      method: 'PUT',
      url: '/api/settings/music-concerts',
      headers: { 'x-api-key': 'key-admin' },
      payload: { enabled: true, city: 'Austin', country: 'US' },
    });
    assert.equal(putConcert.statusCode, 200);
    assert.equal(putConcert.json().city, 'Austin');

    const check1 = (await app.inject({ method: 'POST', url: '/api/music/concerts/check-now', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(check1.checkedArtists, 1);
    assert.equal(check1.newAlerts, 1);

    const check2 = (await app.inject({ method: 'POST', url: '/api/music/concerts/check-now', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(check2.newAlerts, 0);

    const alertsRes = (await app.inject({ method: 'GET', url: '/api/music/concerts/alerts', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(alertsRes.alerts.length, 1);
    assert.equal(alertsRes.alerts[0].city, 'Austin');

    // 2. ListenBrainz Weekly auto-import creates a Muse playlist and upserts cleanly on re-sync.
    const sync1 = (await app.inject({ method: 'POST', url: '/api/music/listenbrainz/sync-playlists', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(sync1.playlistsSynced, 1);
    assert.equal(sync1.tracksImported, 2);

    const sync2 = (await app.inject({ method: 'POST', url: '/api/music/listenbrainz/sync-playlists', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(sync2.playlistsSynced, 1);

    const playlists = (await app.inject({ method: 'GET', url: '/api/music/playlists', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(playlists.playlists.length, 1);
    assert.equal(playlists.playlists[0].trackCount, 2);

    // 3. Smart Duplicate Deduplicator detects MP3 extra, keeps Hi-Res FLAC, and moves only MP3 to Recycle Bin.
    const dupes = (await app.inject({ method: 'GET', url: '/api/music/health/duplicates', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(dupes.groups.length, 1);
    assert.equal(dupes.groups[0].keep.fileId, flacRow!.id);
    assert.equal(dupes.groups[0].extras[0].fileId, mp3Row!.id);

    const clean = (await app.inject({
      method: 'POST',
      url: '/api/music/health/duplicates/clean',
      headers: { 'x-api-key': 'key-admin' },
      payload: {},
    })).json();
    assert.equal(clean.cleaned, 1);
    assert.equal(clean.freedBytes, 1024);
    assert.equal(existsSync(flacPath), true, 'winning Hi-Res FLAC stays untouched');
    assert.equal(existsSync(mp3Path), false, 'inferior MP3 moved to Recycle Bin');

    const dupesAfter = (await app.inject({ method: 'GET', url: '/api/music/health/duplicates', headers: { 'x-api-key': 'key-admin' } })).json();
    assert.equal(dupesAfter.groups.length, 0);

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
    rmSync(musicDir, { recursive: true, force: true });
    rmSync(recycleDir, { recursive: true, force: true });
  }
});
