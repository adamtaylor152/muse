import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';
import { formatM3u8 } from '../src/music-studio.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const url = process.env.DATABASE_URL;

test('formatM3u8 produces clean Extended M3U8 output', () => {
  const out = formatM3u8('Late Night\nDrive', [
    { title: 'Midnight City', artistName: 'M83', durationMs: 243_000, filePath: '/music/M83/01 Midnight City.flac' },
    { title: 'Borderline', artistName: 'Tame Impala', durationMs: null, filePath: null },
  ]);
  assert.ok(out.startsWith('#EXTM3U\n#PLAYLIST:Late Night Drive\n'));
  assert.ok(out.includes('#EXTINF:243,M83 - Midnight City\n/music/M83/01 Midnight City.flac\n'));
  assert.ok(out.includes('#EXTINF:-1,Tame Impala - Borderline\nTame Impala - Borderline\n'));
});

test('Music Studio: likes, Focus tracks filtering, Studio Home, playlist pinning/folders, M3U8 export & acquire-missing', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_mstudio_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    await db.query(
      `insert into app_user (username, password_hash, roles, api_key) values ('alice', $1, '{admin}', $2), ('bob', $1, '{request}', $3)`,
      [pw, hashToken('key-alice'), hashToken('key-bob')],
    );

    // Seed three albums/tracks: 24-bit Hi-Res FLAC, MP3 320 lossy, and probed ALAC .m4a (without facts.lossless)
    const { rows: [album1] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, genres, metadata, added_at, status)
       values ('album', 'Hurry Up, We''re Dreaming', 2011, '{Synth-Pop,Electronic}', '{"artistName":"M83"}', now(), 'active')
       returning id`,
    );
    const { rows: [u1] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata)
       values ($1, 'track', '{"disc":1,"track":2}', 'Midnight City', '{"lengthMs":243000}')
       returning id`,
      [album1!.id],
    );
    const { rows: [f1] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], '/music/M83/02 Midnight City.flac', 64000000, '{"lossless":true,"mediaInfo":{"musicFormat":"flac-24bit","audioBitDepth":24,"audioSampleRateKhz":96,"bitrateKbps":2840}}')
       returning id`,
      [album1!.id, u1!.id],
    );
    const { rows: [u1b] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata)
       values ($1, 'track', '{"disc":1,"track":1}', 'Intro', '{"lengthMs":322000}')
       returning id`,
      [album1!.id],
    );
    const { rows: [f1b] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], '/music/M83/01 Intro.m4a', 38000000, '{"mediaInfo":{"musicFormat":"alac","audioBitDepth":16,"audioSampleRateKhz":44.1,"bitrateKbps":940}}')
       returning id`,
      [album1!.id, u1b!.id],
    );

    const { rows: [album2] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, genres, metadata, added_at, status)
       values ('album', 'In Rainbows', 2007, '{Alternative Rock}', '{"artistName":"Radiohead"}', now() - interval '2 days', 'active')
       returning id`,
    );
    const { rows: [u2] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata)
       values ($1, 'track', '{"disc":1,"track":4}', 'Weird Fishes / Arpeggi', '{"lengthMs":318000}')
       returning id`,
      [album2!.id],
    );
    const { rows: [f2] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts)
       values ($1, array[$2::uuid], '/music/Radiohead/04 Weird Fishes.mp3', 12000000, '{"lossless":false,"mediaInfo":{"musicFormat":"mp3-320","bitrateKbps":320}}')
       returning id`,
      [album2!.id, u2!.id],
    );

    // Stub fetch so acquire-missing can resolve a MusicBrainz recording cleanly without hitting the network.
    const fakeRecMbid = '11111111-2222-4333-8444-555555555555';
    const stubFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes(`/recording/${fakeRecMbid}`)) {
        return new Response(JSON.stringify({
          id: fakeRecMbid,
          title: 'Borderline',
          length: 237000,
          'artist-credit': [{ name: 'Tame Impala', artist: { id: '22222222-3333-4444-8555-666666666666', name: 'Tame Impala' } }],
          releases: [],
          genres: [{ name: 'psychedelic pop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const app = await buildApp({ db, fetch: stubFetch });
    const headers = { 'x-api-key': 'key-alice' };

    // 1. Like track f1
    const likeRes = await app.inject({
      method: 'PUT',
      url: '/api/music/likes',
      headers,
      payload: {
        kind: 'track',
        targetId: `file:${f1!.id}`,
        title: 'Midnight City',
        artistName: 'M83',
        albumTitle: "Hurry Up, We're Dreaming",
        fileId: f1!.id,
        workId: album1!.id,
        durationMs: 243000,
        rating: 5,
      },
    });
    assert.equal(likeRes.statusCode, 200);
    assert.equal(likeRes.json().liked, true);

    const keysRes = await app.inject({ method: 'GET', url: '/api/music/likes/keys', headers });
    assert.equal(keysRes.statusCode, 200);
    assert.equal(keysRes.json().trackCount, 1);
    assert.ok(keysRes.json().keys.includes(`track:file:${f1!.id}`));

    const likesList = (await app.inject({ method: 'GET', url: '/api/music/likes?kind=track', headers })).json();
    assert.equal(likesList.total, 1);
    assert.equal(likesList.items[0].lossless, true);
    assert.equal(likesList.items[0].bitDepth, 24);

    // 2. Focus Tracks API: filter by quality=hires, quality=lossless (incl. probed ALAC .m4a), quality=lossy, liked=true, workId, q
    const allTracks = (await app.inject({ method: 'GET', url: '/api/music/tracks', headers })).json();
    assert.equal(allTracks.total, 3);
    assert.equal(allTracks.facets.hiresCount, 1);
    assert.equal(allTracks.facets.losslessCount, 2);
    assert.equal(allTracks.facets.likedCount, 1);

    const albumScoped = (await app.inject({ method: 'GET', url: `/api/music/tracks?workId=${album1!.id}`, headers })).json();
    assert.equal(albumScoped.filteredTotal, 2);
    assert.equal(albumScoped.items[0].fileId, f1b!.id, 'album-scoped query orders by disc/track asc (track 1 first)');
    assert.equal(albumScoped.items[0].lossless, true, 'probed ALAC .m4a classified as lossless');
    assert.equal(albumScoped.items[1].fileId, f1!.id);

    const hiResTracks = (await app.inject({ method: 'GET', url: '/api/music/tracks?quality=hires', headers })).json();
    assert.equal(hiResTracks.filteredTotal, 1);
    assert.equal(hiResTracks.items[0].fileId, f1!.id);
    assert.equal(hiResTracks.items[0].hiRes, true);
    assert.equal(hiResTracks.items[0].liked, true);

    const lossyTracks = (await app.inject({ method: 'GET', url: '/api/music/tracks?quality=lossy&q=fishes', headers })).json();
    assert.equal(lossyTracks.filteredTotal, 1);
    assert.equal(lossyTracks.items[0].fileId, f2!.id);

    const likedTracks = (await app.inject({ method: 'GET', url: '/api/music/tracks?liked=true', headers })).json();
    assert.equal(likedTracks.filteredTotal, 1);
    assert.equal(likedTracks.items[0].title, 'Midnight City');

    // Non-admin member Bob can write & delete his own likes (MEMBER_WRITES) including non-UUID file:custom targets.
    const bobHeaders = { 'x-api-key': 'key-bob' };
    const bobLike = await app.inject({
      method: 'PUT',
      url: '/api/music/likes',
      headers: bobHeaders,
      payload: { kind: 'track', targetId: 'file:custom', title: 'Custom Track', artistName: 'Indie Artist' },
    });
    assert.equal(bobLike.statusCode, 200);
    const bobDel = await app.inject({
      method: 'DELETE',
      url: `/api/music/likes/track/${encodeURIComponent('file:custom')}`,
      headers: bobHeaders,
    });
    assert.equal(bobDel.statusCode, 200);
    assert.equal(bobDel.json().removed, true);

    // 3. Playlist pinning, folder assignment, metadata PATCH preserving Studio fields, M3U8 export, approval-gated & admin Acquire Missing, and file reconciliation
    const pl = (await app.inject({
      method: 'POST',
      url: '/api/music/playlists',
      headers,
      payload: {
        title: 'Late Night Drive',
        tracks: [
          { fileId: f1!.id, workId: album1!.id, title: 'Midnight City', artistName: 'M83', durationMs: 243000 },
          { mbid: fakeRecMbid, title: 'Borderline', artistName: 'Tame Impala', durationMs: 237000 },
        ],
      },
    })).json();

    const pinRes = await app.inject({
      method: 'PATCH',
      url: `/api/music/playlists/${pl.id}/studio`,
      headers,
      payload: { pinned: true, folderName: 'Night Vibes' },
    });
    assert.equal(pinRes.statusCode, 200);
    assert.equal(pinRes.json().pinned, true);
    assert.equal(pinRes.json().folderName, 'Night Vibes');

    const patchMeta = (await app.inject({
      method: 'PATCH',
      url: `/api/music/playlists/${pl.id}`,
      headers,
      payload: { description: 'Updated desc' },
    })).json();
    assert.equal(patchMeta.pinned, true, 'metadata PATCH preserves pinned');
    assert.equal(patchMeta.folderName, 'Night Vibes', 'metadata PATCH preserves folderName');

    const plList = (await app.inject({ method: 'GET', url: '/api/music/playlists', headers })).json();
    assert.equal(plList.playlists[0].pinned, true);
    assert.equal(plList.playlists[0].folderName, 'Night Vibes');

    const m3uRes = await app.inject({ method: 'GET', url: `/api/music/playlists/${pl.id}/export.m3u8`, headers });
    assert.equal(m3uRes.statusCode, 200);
    assert.ok(m3uRes.body.includes('#EXTM3U'));
    assert.ok(m3uRes.body.includes('/music/M83/02 Midnight City.flac'));

    // Non-admin requester Bob triggers pending request (not immediate download).
    const bobAcqRes = await app.inject({ method: 'POST', url: `/api/music/playlists/${pl.id}/acquire-missing`, headers: bobHeaders });
    assert.equal(bobAcqRes.statusCode, 200);
    assert.equal(bobAcqRes.json().queued, 0);
    assert.equal(bobAcqRes.json().requested, 1);

    // Admin Alice triggers immediate acquisition; then simulate imported file on that work & verify playlist reconciliation.
    const acqRes = await app.inject({ method: 'POST', url: `/api/music/playlists/${pl.id}/acquire-missing`, headers });
    assert.equal(acqRes.statusCode, 200);
    assert.equal(acqRes.json().totalMissing, 1);
    assert.equal(acqRes.json().queued, 1);

    const { rows: [recWork] } = await db.query<{ work_id: string }>(
      `select work_id from external_id where provider = 'musicbrainz' and namespace = 'recording' and lower(value) = lower($1)`,
      [fakeRecMbid],
    );
    const { rows: [acqFile] } = await db.query<{ id: string }>(
      `insert into file (work_id, path, size, facts) values ($1, '/music/Tame Impala/Borderline.flac', 32000000, '{"lossless":true}') returning id`,
      [recWork!.work_id],
    );
    const plAfterImport = (await app.inject({ method: 'GET', url: `/api/music/playlists/${pl.id}`, headers })).json();
    assert.equal(plAfterImport.tracks[1].fileId, acqFile!.id, 'playlist GET resolves newly acquired file');
    const acqAgain = (await app.inject({ method: 'POST', url: `/api/music/playlists/${pl.id}/acquire-missing`, headers })).json();
    assert.equal(acqAgain.totalMissing, 0, 'reconciled track is not selected for acquisition again');

    // 4. Studio Home summary
    const homeRes = await app.inject({ method: 'GET', url: '/api/music/studio/home', headers });
    assert.equal(homeRes.statusCode, 200);
    const home = homeRes.json();
    assert.equal(home.stats.totalTracks, 4);
    assert.equal(home.stats.likedCount, 1);
    assert.equal(home.stats.losslessPct, 75);
    assert.equal(home.stats.hiresCount, 1);
    assert.equal(home.quickAccess[0].kind, 'liked');
    assert.equal(home.quickAccess[1].kind, 'playlist');
    assert.equal(home.quickAccess[1].title, 'Late Night Drive');

    // 5. Unlike track f1
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/music/likes/track/${encodeURIComponent(`file:${f1!.id}`)}`,
      headers,
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().removed, true);
    const keysAfter = (await app.inject({ method: 'GET', url: '/api/music/likes/keys', headers })).json();
    assert.equal(keysAfter.trackCount, 0);

    await app.close();
  } finally {
    await db.end();
    const dropPool = new pg.Pool({ connectionString: url });
    await dropPool.query(`drop schema if exists ${schema} cascade`);
    await dropPool.end();
  }
});
