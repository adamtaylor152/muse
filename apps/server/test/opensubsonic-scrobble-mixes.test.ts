import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildApp } from '../src/app.ts';
import { signLastFmParams } from '../src/opensubsonic.ts';
import { testDb } from './db.ts';

test('signLastFmParams computes deterministic MD5 signature excluding format', () => {
  const sig = signLastFmParams({ method: 'track.scrobble', api_key: 'k1', sk: 's1', artist: 'A', track: 'T', format: 'json' }, 'secret');
  const expected = createHash('md5').update('api_keyk1artistAmethodtrack.scrobblesks1trackTsecret').digest('hex');
  assert.equal(sig, expected);
});

test('OpenSubsonic API, two-way scrobbling, and Daily Mixes work end-to-end', async () => {
  const { db, drop } = await testDb('opensubsonic_scrobble_mixes');
  const dir = await mkdtemp(join(tmpdir(), 'muse-subsonic-'));
  const outbound: { url: string; body?: string }[] = [];
  try {
    const audioPath = join(dir, '01-track.mp3');
    const audioBytes = Buffer.from('ID3FAKE_MP3_STREAM_BYTES_0123456789');
    await writeFile(audioPath, audioBytes);
    await writeFile(join(dir, '01-track.lrc'), '[00:05.00]Hello OpenSubsonic\n[00:10.00]Second synced line\n');

    const { rows: [work] } = await db.query<{ id: string }>(
      `insert into work (kind, title, year, metadata, added_at, status)
       values ('album', 'Discovery', 2001, '{"artistName":"Daft Punk","albumTitle":"Discovery","genres":["Electronic"]}'::jsonb, now(), 'active')
       returning id`,
    );
    const { rows: [unit] } = await db.query<{ id: string }>(
      `insert into unit (work_id, kind, numbering, title, metadata)
       values ($1, 'track', '{"disc":1,"track":1}'::jsonb, 'One More Time', '{"lengthMs":320000}'::jsonb)
       returning id`,
      [work!.id],
    );
    const { rows: [file] } = await db.query<{ id: string }>(
      `insert into file (work_id, unit_ids, path, size, facts, imported_at)
       values ($1, array[$2::uuid], $3, $4, '{"bitrateKbps":320}'::jsonb, now())
       returning id`,
      [work!.id, unit!.id, audioPath, audioBytes.length],
    );

    const app = buildApp({
      db,
      fetch: async (url, init) => {
        const u = String(url);
        outbound.push({ url: u, body: init?.body ? String(init.body) : undefined });
        if (u.includes('method=user.getlovedtracks')) {
          return new Response(JSON.stringify({ lovedtracks: { track: [{ name: 'One More Time', artist: { name: 'Daft Punk' } }] } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ status: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'alice', password: 'password1234' } });
    assert.equal(setup.statusCode, 201);
    const cookie = String(setup.headers['set-cookie']).split(';')[0]!;

    // 1. Generate per-user Subsonic app password
    const credRes = await app.inject({ method: 'POST', url: '/api/me/subsonic-credentials', headers: { cookie }, payload: {} });
    assert.equal(credRes.statusCode, 200);
    const { username, password } = credRes.json() as { username: string; password: string };
    assert.equal(username, 'alice');
    assert.ok(password.length >= 12);

    const salt = 'mysalt99';
    const token = createHash('md5').update(`${password}${salt}`).digest('hex');
    const authQs = `u=${username}&t=${token}&s=${salt}&v=1.16.1&c=Amperfy`;

    // 2. OpenSubsonic ping (JSON & XML) + auth failure
    const badPing = await app.inject({ method: 'GET', url: `/rest/ping.view?u=${username}&p=wrong&f=json` });
    assert.equal(badPing.json()['subsonic-response'].status, 'failed');

    // Wrong passwords are counted per address and name: after 30 in ten minutes, even the right one waits there.
    // Other addresses, other names at that address, and requests that name nobody are not held up.
    const elsewhere = { remoteAddress: '203.0.113.50' };
    for (let i = 0; i < 40; i++) await app.inject({ method: 'GET', url: '/rest/ping.view?f=json', ...elsewhere });
    for (let i = 0; i < 30; i++) await app.inject({ method: 'GET', url: `/rest/ping.view?u=${username}&p=wrong${i}&f=json`, ...elsewhere });
    const held = await app.inject({ method: 'GET', url: `/rest/ping.view?${authQs}&f=json`, ...elsewhere });
    assert.deepEqual([held.statusCode, held.json()['subsonic-response'].status, Number(held.headers['retry-after']) > 0], [429, 'failed', true]);
    assert.equal((await app.inject({ method: 'GET', url: '/rest/ping.view?u=someone-else&p=x&f=json', ...elsewhere })).statusCode, 200);
    // Sent together, guesses are not all answered before the first is counted: at most 60 are looked at.
    const burst = await Promise.all(Array.from({ length: 200 }, (_, i) => app.inject({ method: 'GET', url: `/rest/ping.view?u=burst&p=g${i}&f=json`, remoteAddress: '203.0.113.51' })));
    assert.ok(burst.filter((r) => r.statusCode !== 429).length <= 60, `${burst.filter((r) => r.statusCode !== 429).length} answered`);
    const jsonPing = await app.inject({ method: 'GET', url: `/rest/ping.view?${authQs}&f=json` });
    assert.equal(jsonPing.statusCode, 200);
    assert.equal(jsonPing.json()['subsonic-response'].status, 'ok');
    assert.equal(jsonPing.json()['subsonic-response'].openSubsonic, true);

    const xmlPing = await app.inject({ method: 'GET', url: `/rest/ping.view?${authQs}&f=xml` });
    assert.match(xmlPing.body, /<subsonic-response[^>]+status="ok"/);

    // 3. Browse artists, albums, search3, lyrics, star, and Range stream
    const artists = await app.inject({ method: 'GET', url: `/rest/getArtists.view?${authQs}&f=json` });
    assert.equal(artists.json()['subsonic-response'].artists.index[0].artist[0].name, 'Daft Punk');

    const album = await app.inject({ method: 'GET', url: `/rest/getAlbum.view?${authQs}&id=${work!.id}&f=json` });
    assert.equal(album.json()['subsonic-response'].album.song[0].title, 'One More Time');

    const search = await app.inject({ method: 'GET', url: `/rest/search3.view?${authQs}&query=One%20More&f=json` });
    assert.equal(search.json()['subsonic-response'].searchResult3.song.length, 1);

    const lyrics = await app.inject({ method: 'GET', url: `/rest/getLyricsBySongId.view?${authQs}&id=${file!.id}&f=json` });
    assert.equal(lyrics.json()['subsonic-response'].lyricsList.structuredLyrics[0].synced, true);
    assert.equal(lyrics.json()['subsonic-response'].lyricsList.structuredLyrics[0].line[0].value, 'Hello OpenSubsonic');

    const stream = await app.inject({ method: 'GET', url: `/rest/stream.view?${authQs}&id=${file!.id}`, headers: { range: 'bytes=0-9' } });
    assert.equal(stream.statusCode, 206);
    assert.equal(stream.rawPayload.length, 10);

    // 4. Configure Last.fm two-way scrobbling + Now Playing + Loved sync
    const saveLfm = await app.inject({
      method: 'PUT',
      url: '/api/me/scrobble-services',
      headers: { cookie },
      payload: { lastfm: { username: 'alice_lfm', apiKey: 'lfm-k', apiSecret: 'lfm-sec', sessionKey: 'lfm-sk', scrobble: true, nowPlaying: true } },
    });
    assert.equal(saveLfm.statusCode, 200);
    assert.equal(saveLfm.json().lastfmConfigured, true);

    const np = await app.inject({
      method: 'POST',
      url: '/api/music/scrobble/now-playing',
      headers: { cookie },
      payload: { artist: 'Daft Punk', title: 'One More Time', album: 'Discovery', durationSec: 320 },
    });
    assert.equal(np.statusCode, 200);
    assert.equal(np.json().lastfm, true);
    assert.ok(outbound.some((c) => c.url.includes('audioscrobbler.com') && c.body?.includes('track.updateNowPlaying')));

    const loved = await app.inject({ method: 'POST', url: '/api/me/scrobble-services/sync-loved', headers: { cookie } });
    assert.equal(loved.statusCode, 200);
    assert.equal(loved.json().importedFromLastFm, 1);

    // 5. Daily Mixes generation & Save as Playlist
    const mixesRes = await app.inject({ method: 'GET', url: '/api/music/daily-mixes', headers: { cookie } });
    assert.equal(mixesRes.statusCode, 200);
    const mixes = mixesRes.json().mixes as { id: string; tracks: unknown[] }[];
    assert.ok(mixes.length >= 2);

    const saveMix = await app.inject({ method: 'POST', url: `/api/music/daily-mixes/${mixes[0]!.id}/save`, headers: { cookie } });
    assert.equal(saveMix.statusCode, 200);
    assert.equal(saveMix.json().ok, true);
    assert.ok(saveMix.json().playlistId);

    await app.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
    await drop();
  }
});
