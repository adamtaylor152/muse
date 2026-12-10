// Track 3 integration tests: Full-track audio streaming (with HTTP Range 206),
// Smart Music Auto-Mixes (with Plex/Jellyfin/Navidrome playlist sync),
// and Album Cover Art & Edition switching (with local cover.jpg rewrite).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';
import { CAA_RELEASE_COVER, COVER } from '../src/music.ts';
import { refreshPlays } from '../src/plays.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let mediaDir = '';

const RG_1 = 'b1392450-e666-3926-a536-22c65f834433';
const REL_STD = '11111111-1111-4111-8111-111111111111';
const REL_DELUXE = '22222222-2222-4222-8222-222222222222';
const REC_1 = '384417ad-8ba4-4709-a7d0-9dd293c8545e';
const REC_2 = '484417ad-8ba4-4709-a7d0-9dd293c8545f';
const ART_1 = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';

before(async () => {
  mediaDir = await mkdtemp(join(tmpdir(), 'muse-t3-music-'));
  if (!url) return;
  schema = `test_t3_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  try { await migrate(c); } finally { c.release(); }
});

after(async () => {
  await rm(mediaDir, { recursive: true, force: true });
  if (!db) return;
  await db.end();
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.end();
});

test('Track 3: full-track audio streaming (200/206/416), Smart Mixes + Subsonic sync, and Cover Art + Edition switcher', { skip }, async () => {
  const flacPath = join(mediaDir, '01 Airbag.flac');
  const mp3Path = join(mediaDir, '02 Paranoid Android.mp3');
  const moviePath = join(mediaDir, 'Movie.mkv');
  const flacBytes = Buffer.from('fLaC' + 'A'.repeat(60)); // 64 bytes
  const mp3Bytes = Buffer.from('ID3' + 'B'.repeat(45));
  await writeFile(flacPath, flacBytes);
  await writeFile(mp3Path, mp3Bytes);
  await writeFile(moviePath, Buffer.from('not-audio'));

  // Create album directory for cover.jpg rewrite test
  const coverDir = await mkdtemp(join(mediaDir, 'album-'));
  const coverBytesDeluxe = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x42)]);
  const coverBytesDefault = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x24)]);
  const subsonicCalls: string[] = [];

  const stubFetch: typeof fetch = (async (input) => {
    const u = new URL(String(input));
    // Subsonic playlist save endpoint
    if (u.hostname === 'navidrome.test') {
      subsonicCalls.push(`${u.pathname}${u.search}`);
      return new Response(JSON.stringify({
        'subsonic-response': { status: 'ok', version: '1.16.1', playlist: { id: 'pl-smart-1', name: u.searchParams.get('name') ?? '' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    // Cover Art Archive
    if (u.hostname === 'coverartarchive.org') {
      const body = u.pathname.includes(REL_DELUXE) ? coverBytesDeluxe : coverBytesDefault;
      return new Response(body, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    // MusicBrainz release group & releases
    if (u.hostname === 'musicbrainz.org') {
      if (u.pathname.includes(`/release-group/${RG_1}`)) {
        return new Response(JSON.stringify({
          id: RG_1,
          title: 'OK Computer',
          'primary-type': 'Album',
          'secondary-types': [],
          'first-release-date': '1997-05-21',
          'artist-credit': [{ name: 'Radiohead', artist: { id: ART_1, name: 'Radiohead' } }],
          genres: [{ name: 'alternative rock', count: 10 }],
          relations: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.pathname.includes('/release')) {
        return new Response(JSON.stringify({
          'release-count': 2,
          releases: [
            {
              id: REL_STD,
              title: 'OK Computer',
              date: '1997-05-21',
              country: 'GB',
              status: 'Official',
              disambiguation: '',
              media: [{
                position: 1,
                format: 'CD',
                tracks: [
                  { id: 't-std-1', number: '1', position: 1, title: 'Airbag', length: 284000, recording: { id: REC_1, title: 'Airbag', length: 284000 } },
                ],
              }],
            },
            {
              id: REL_DELUXE,
              title: 'OK Computer OKNOTOK 1997 2017',
              date: '2017-06-23',
              country: 'XW',
              status: 'Official',
              disambiguation: '20th Anniversary Vinyl',
              media: [{
                position: 1,
                format: '12" Vinyl',
                tracks: [
                  { id: 't-dlx-1', number: '1', position: 1, title: 'Airbag', length: 284000, recording: { id: REC_1, title: 'Airbag', length: 284000 } },
                  { id: 't-dlx-2', number: '2', position: 2, title: 'I Promise', length: 239000, recording: { id: REC_2, title: 'I Promise', length: 239000 } },
                ],
              }],
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ 'release-group-count': 0, 'release-groups': [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const app = await buildApp({ db, fetch: stubFetch });
  try {
    // Seed 2 albums (1 FLAC unplayed + coverDir, 1 MP3 forgotten favorite played 45 days ago) + 1 movie
    const { rows: [alb1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, path, added_at, metadata)
       values ('album', 'OK Computer', 1997, $1, now(), $2) returning id`,
      [coverDir, JSON.stringify({ artistName: 'Radiohead', poster_path: COVER(RG_1), edition: { mbid: REL_STD, title: 'OK Computer', pinned: false } })],
    );
    await db.query(
      `insert into external_id (provider, namespace, value, work_id) values ('musicbrainz', 'release_group', $1, $2)`,
      [RG_1, alb1!.id],
    );
    const { rows: [unit1] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering, metadata)
       values ($1, 'track', 'Airbag', '{"disc":1,"track":1}', $2) returning id`,
      [alb1!.id, JSON.stringify({ lengthMs: 284000, recordingMbid: REC_1 })],
    );
    await db.query(
      `insert into external_id (provider, namespace, value, unit_id) values ('musicbrainz', 'track', 't-std-1', $1)`,
      [unit1!.id],
    );
    const { rows: [flacFile] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], $3, $4, '{"lossless":true,"bitDepth":24,"mediaInfo":{"musicFormat":"flac"}}') returning id`,
      [alb1!.id, unit1!.id, flacPath, flacBytes.length],
    );

    const { rows: [alb2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at, metadata)
       values ('album', 'The Bends', 1995, now() - interval '90 days', '{"artistName":"Radiohead"}') returning id`,
    );
    const { rows: [unit2] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, title, numbering, metadata)
       values ($1, 'track', 'Paranoid Android', '{"disc":1,"track":2}', $2) returning id`,
      [alb2!.id, JSON.stringify({ lengthMs: 383000, recordingMbid: REC_2 })],
    );
    await db.query(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], $3, $4, '{"mediaInfo":{"musicFormat":"mp3"}}')`,
      [alb2!.id, unit2!.id, mp3Path, mp3Bytes.length],
    );

    // Non-music movie file to verify stream route refuses non-music files
    const { rows: [mov] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, added_at) values ('movie', 'Dune', 2021, now()) returning id`,
    );
    const { rows: [movFile] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size) values ($1, $2, 9) returning id`,
      [mov!.id, moviePath],
    );

    // Media server (Subsonic/Navidrome) + matched track item + old play_history for alb2
    const { rows: [srv] } = await db.query<{ id: string }>(
      `insert into media_server (kind, name, settings)
       values ('subsonic', 'Navidrome', '{"url":"https://navidrome.test","username":"u","password":"p"}') returning id`,
    );
    await db.query(
      `insert into media_item (server_id, section_key, key, type, title, work_id, unit_id, match)
       values
         ($1, 'music', 'song-airbag-1', 'track', 'Airbag', $2, $3, 'matched'),
         ($1, 'music', 'k-old-1', 'track', 'Paranoid Android', $4, $5, 'matched')`,
      [srv!.id, alb1!.id, unit1!.id, alb2!.id, unit2!.id],
    );
    await db.query(
      `insert into play_event (server_id, session, item_key, account, account_name, media_type, title, show_title, album_title, work_id, unit_id, state, position_ms, duration_ms, at)
       values
         ($1, 'old-s1', 'k-old-1', 'acc1', 'alex', 'track', 'Paranoid Android', 'Radiohead', 'The Bends', $2, $3, 'playing', 0, 383000, now() - interval '45 days'),
         ($1, 'old-s1', 'k-old-1', 'acc1', 'alex', 'track', 'Paranoid Android', 'Radiohead', 'The Bends', $2, $3, 'stopped', 383000, 383000, now() - interval '45 days' + interval '6 minutes'),
         ($1, 'old-s2', 'k-old-1', 'acc1', 'alex', 'track', 'Paranoid Android', 'Radiohead', 'The Bends', $2, $3, 'playing', 0, 383000, now() - interval '40 days'),
         ($1, 'old-s2', 'k-old-1', 'acc1', 'alex', 'track', 'Paranoid Android', 'Radiohead', 'The Bends', $2, $3, 'stopped', 383000, 383000, now() - interval '40 days' + interval '6 minutes')`,
      [srv!.id, alb2!.id, unit2!.id],
    );
    await refreshPlays(db);

    // 1. Full-track audio streaming (200, 206 Range, 416 invalid range, 404 non-music)
    const fullRes = await app.inject({ url: `/api/music/stream/${flacFile!.id}` });
    assert.equal(fullRes.statusCode, 200);
    assert.equal(fullRes.headers['content-type'], 'audio/flac');
    assert.equal(fullRes.headers['accept-ranges'], 'bytes');
    assert.deepEqual(fullRes.rawPayload, flacBytes);

    const rangeRes = await app.inject({ url: `/api/music/stream/${flacFile!.id}`, headers: { range: 'bytes=0-15' } });
    assert.equal(rangeRes.statusCode, 206);
    assert.equal(rangeRes.headers['content-range'], `bytes 0-15/${flacBytes.length}`);
    assert.equal(rangeRes.headers['content-length'], '16');
    assert.deepEqual(rangeRes.rawPayload, flacBytes.subarray(0, 16));

    const badRange = await app.inject({ url: `/api/music/stream/${flacFile!.id}`, headers: { range: 'bytes=500-600' } });
    assert.equal(badRange.statusCode, 416);

    const nonMusicRes = await app.inject({ url: `/api/music/stream/${movFile!.id}` });
    assert.equal(nonMusicRes.statusCode, 404);

    // Album hero endpoint exposes fileId on owned tracks
    const albHero = (await app.inject({ url: `/api/music/album/${RG_1}` })).json();
    assert.equal(albHero.tracks[0].fileId, flacFile!.id);
    assert.equal(albHero.tracks[0].hasFile, true);

    // 2. Smart Music Auto-Mixes & Subsonic playlist sync
    const mixesRes = await app.inject({ url: '/api/music/mixes' });
    assert.equal(mixesRes.statusCode, 200);
    const mixesBody = mixesRes.json() as { mixes: { slug: string; trackCount: number; tracks: { title: string; fileId: string }[] }[]; hasMediaServers: boolean };
    assert.equal(mixesBody.hasMediaServers, true);
    const bySlug = new Map(mixesBody.mixes.map((m) => [m.slug, m]));
    assert.equal(bySlug.get('forgotten-favorites')?.tracks[0]?.title, 'Paranoid Android');
    assert.equal(bySlug.get('unplayed-albums')?.tracks.some((t) => t.title === 'Airbag'), true);
    assert.equal(bySlug.get('new-arrivals')?.tracks[0]?.title, 'Airbag');
    assert.equal(bySlug.get('lossless-showcase')?.tracks.length, 1);
    assert.equal(bySlug.get('lossless-showcase')?.tracks[0]?.fileId, flacFile!.id);

    const syncRes = await app.inject({ method: 'POST', url: '/api/music/mixes/lossless-showcase/sync' });
    assert.equal(syncRes.statusCode, 200);
    const syncBody = syncRes.json() as { synced: number; servers: string[]; title: string };
    assert.equal(syncBody.synced, 1);
    assert.deepEqual(syncBody.servers, ['Navidrome']);
    assert.equal(syncBody.title, 'Muse Mix: Lossless showcase');
    assert.ok(subsonicCalls.some((c) => c.includes('createPlaylist') && c.includes('songId=song-airbag-1')));

    // 3. Cover Art & Edition Switcher
    const edRes = await app.inject({ url: `/api/music/albums/${alb1!.id}/editions` });
    assert.equal(edRes.statusCode, 200);
    const editions = edRes.json() as { mbid: string; coverUrl: string; fallbackCoverUrl: string; currentCover: boolean }[];
    assert.equal(editions.length, 2);
    assert.equal(editions[1]!.coverUrl, CAA_RELEASE_COVER(REL_DELUXE));
    assert.equal(editions[1]!.fallbackCoverUrl, COVER(RG_1));
    assert.equal(editions[1]!.currentCover, false);

    // Reject untrusted cover hosts
    const badCover = await app.inject({ method: 'PUT', url: `/api/music/albums/${alb1!.id}/cover`, payload: { coverUrl: 'https://evil.example/hack.jpg' } });
    assert.equal(badCover.statusCode, 400);

    // Switch cover art to Deluxe Vinyl pressing → updates DB + rewrites cover.jpg on disk
    const deluxeCover = CAA_RELEASE_COVER(REL_DELUXE);
    const coverRes = await app.inject({ method: 'PUT', url: `/api/music/albums/${alb1!.id}/cover`, payload: { coverUrl: deluxeCover } });
    assert.equal(coverRes.statusCode, 200);
    assert.deepEqual(coverRes.json(), { coverUrl: deluxeCover, customCover: true, writtenToDisk: true });
    assert.deepEqual(await readFile(join(coverDir, 'cover.jpg')), coverBytesDeluxe);

    // Switching edition preserves custom cover art
    const edPut = await app.inject({ method: 'PUT', url: `/api/music/albums/${alb1!.id}/edition`, payload: { mbid: REL_DELUXE } });
    assert.equal(edPut.statusCode, 204);
    const albAfter = (await app.inject({ url: `/api/music/album/${RG_1}` })).json();
    assert.equal(albAfter.coverUrl, deluxeCover);
    assert.equal(albAfter.customCover, true);
    assert.equal(albAfter.tracks.length, 2);

    // Reset cover back to release-group default
    const resetRes = await app.inject({ method: 'PUT', url: `/api/music/albums/${alb1!.id}/cover`, payload: { coverUrl: null } });
    assert.equal(resetRes.statusCode, 200);
    assert.deepEqual(resetRes.json(), { coverUrl: COVER(RG_1), customCover: false, writtenToDisk: true });
    assert.deepEqual(await readFile(join(coverDir, 'cover.jpg')), coverBytesDefault);
  } finally {
    await app.close();
  }
});
