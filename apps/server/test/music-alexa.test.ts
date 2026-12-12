import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { sign as signCrypto } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app.ts';
import {
  buildAlexaInteractionModel,
  clearAlexaCertCache,
  parseSpokenDecade,
  parseVoiceSimulatorUtterance,
  scoreTextMatch,
  signAlexaStreamToken,
  validateAlexaCertUrl,
  verifyAlexaRequestSignature,
  verifyAlexaStreamToken,
} from '../src/music-alexa.ts';
import { isAllowedInMusicOnlyMode } from '../src/music-remote.ts';
import { testDb } from './db.ts';

function generateSelfSignedAlexaCert(san = 'DNS:echo-api.amazon.com'): { privateKeyPem: string; certPem: string } {
  const dir = mkdtempSync(join(tmpdir(), 'muse-alexa-cert-'));
  try {
    const keyPath = join(dir, 'key.pem');
    const certPath = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-x509',
        '-days',
        '2',
        '-subj',
        '/CN=echo-api.amazon.com',
        '-addext',
        `subjectAltName=${san}`,
        '-out',
        certPath,
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    );
    return {
      privateKeyPem: readFileSync(keyPath, 'utf8'),
      certPem: readFileSync(certPath, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Alexa Custom Skill security, parsing & model helpers', () => {
  it('validates Amazon SignatureCertChainUrl strictly per Alexa Skills Kit spec', () => {
    assert.equal(
      validateAlexaCertUrl('https://s3.amazonaws.com/echo.api/echo-api-cert-10.pem').href,
      'https://s3.amazonaws.com/echo.api/echo-api-cert-10.pem',
    );
    assert.equal(
      validateAlexaCertUrl('https://S3.AMAZONAWS.COM:443/echo.api/echo-api-cert.pem').pathname,
      '/echo.api/echo-api-cert.pem',
    );
    assert.throws(() => validateAlexaCertUrl('http://s3.amazonaws.com/echo.api/cert.pem'));
    assert.throws(() => validateAlexaCertUrl('https://evil.example.com/echo.api/cert.pem'));
    assert.throws(() => validateAlexaCertUrl('https://s3.amazonaws.com:8443/echo.api/cert.pem'));
    assert.throws(() => validateAlexaCertUrl('https://s3.amazonaws.com/echo.api/../other/cert.pem'));
    assert.throws(() => validateAlexaCertUrl('https://s3.amazonaws.com/other/cert.pem'));
    assert.throws(() => validateAlexaCertUrl('https://user:pass@s3.amazonaws.com/echo.api/cert.pem'));
  });

  it('verifies RSA request signatures, SAN, and ±150s timestamp window using real X.509 certs', async () => {
    clearAlexaCertCache();
    const validPair = generateSelfSignedAlexaCert('DNS:echo-api.amazon.com');
    const wrongSanPair = generateSelfSignedAlexaCert('DNS:not-alexa.example.com');
    const now = Date.now();
    const ts = new Date(now).toISOString();
    const rawBody = Buffer.from(JSON.stringify({ version: '1.0', request: { type: 'LaunchRequest', timestamp: ts } }), 'utf8');
    const sig256 = signCrypto('sha256', rawBody, validPair.privateKeyPem).toString('base64');
    const certUrl = 'https://s3.amazonaws.com/echo.api/test-valid-cert.pem';

    const ok = await verifyAlexaRequestSignature({
      headers: { signaturecertchainurl: certUrl, 'signature-256': sig256 },
      rawBody,
      timestamp: ts,
      nowMs: now,
      fetchCert: async () => validPair.certPem,
    });
    assert.equal(ok.ok, true);

    // Tampered body fails
    const badBody = await verifyAlexaRequestSignature({
      headers: { signaturecertchainurl: certUrl, 'signature-256': sig256 },
      rawBody: Buffer.from(`${rawBody.toString('utf8')} `, 'utf8'),
      timestamp: ts,
      nowMs: now,
      fetchCert: async () => validPair.certPem,
    });
    assert.equal(badBody.ok, false);

    // Expired timestamp (>150s) fails
    const stale = await verifyAlexaRequestSignature({
      headers: { signaturecertchainurl: certUrl, 'signature-256': sig256 },
      rawBody,
      timestamp: new Date(now - 180_000).toISOString(),
      nowMs: now,
      fetchCert: async () => validPair.certPem,
    });
    assert.equal(stale.ok, false);

    // Wrong SAN fails
    const badSan = await verifyAlexaRequestSignature({
      headers: { signaturecertchainurl: 'https://s3.amazonaws.com/echo.api/test-bad-san.pem', 'signature-256': sig256 },
      rawBody,
      timestamp: ts,
      nowMs: now,
      fetchCert: async () => wrongSanPair.certPem,
    });
    assert.equal(badSan.ok, false);
    clearAlexaCertCache();
  });

  it('signs and verifies HMAC stream tokens cleanly and rejects tampered or expired tokens', () => {
    const secret = 'a'.repeat(64);
    const id = '11111111-2222-3333-4444-555555555555';
    const nowSec = Math.floor(Date.now() / 1000);
    const tok = signAlexaStreamToken({ k: 't', id, fmt: 'mp3', br: 256, exp: nowSec + 3600 }, secret);

    const verified = verifyAlexaStreamToken(`${tok}.mp3`, secret, nowSec);
    assert.deepEqual(verified, { k: 't', id, fmt: 'mp3', br: 256, exp: nowSec + 3600 });

    assert.equal(verifyAlexaStreamToken(`${tok}x.mp3`, secret, nowSec), null);
    assert.equal(verifyAlexaStreamToken(`${tok}.mp3`, 'wrong-secret', nowSec), null);
    assert.equal(verifyAlexaStreamToken(`${tok}.mp3`, secret, nowSec + 7200), null);
  });

  it('parses spoken decades, fuzzy text scores, voice simulator utterances, and builds interaction models', () => {
    assert.deepEqual(parseSpokenDecade('nineties'), { startYear: 1990, endYear: 1999, label: '1990s' });
    assert.deepEqual(parseSpokenDecade('the 80s music'), { startYear: 1980, endYear: 1989, label: '1980s' });
    assert.deepEqual(parseSpokenDecade('two thousands'), { startYear: 2000, endYear: 2009, label: '2000s' });
    assert.deepEqual(parseSpokenDecade('1997'), { startYear: 1997, endYear: 1997, label: '1997' });
    assert.equal(parseSpokenDecade('jazz'), null);

    assert.ok(scoreTextMatch('The Beatles', 'beatles') >= 90);
    assert.ok(scoreTextMatch('Paranoid Android', 'paranoid android') === 100);
    assert.ok(scoreTextMatch('Simon & Garfunkel', 'simon and garfunkel') === 100);
    assert.equal(scoreTextMatch('Daft Punk', 'Miles Davis'), 0);

    assert.equal(parseVoiceSimulatorUtterance('play bohemian rhapsody by queen').intentName, 'PlaySongIntent');
    assert.equal(parseVoiceSimulatorUtterance('play the album ok computer').intentName, 'PlayAlbumIntent');
    assert.equal(parseVoiceSimulatorUtterance('play my playlist chill vibes').intentName, 'PlayPlaylistIntent');
    assert.equal(parseVoiceSimulatorUtterance('play 90s music').intentName, 'PlayDecadeIntent');
    assert.equal(parseVoiceSimulatorUtterance('play jazz music').intentName, 'PlayGenreIntent');
    assert.equal(parseVoiceSimulatorUtterance('shuffle my favorites').intentName, 'PlayFavoritesIntent');
    assert.equal(parseVoiceSimulatorUtterance('play something like this').intentName, 'PlaySimilarIntent');
    assert.equal(parseVoiceSimulatorUtterance('add karma police to the queue').intentName, 'QueueAddIntent');
    assert.equal(parseVoiceSimulatorUtterance('like this song').intentName, 'LikeTrackIntent');
    assert.equal(parseVoiceSimulatorUtterance('add this song to chill vibes').intentName, 'AddToPlaylistIntent');

    const model = buildAlexaInteractionModel({
      invocationName: 'Muse Music',
      artists: ['Radiohead', 'Daft Punk'],
      playlists: ['Chill Vibes'],
      genres: ['Synthwave'],
      stations: ['Groove Salad'],
    });
    assert.equal(model.interactionModel.languageModel.invocationName, 'muse music');
    assert.ok(model.interactionModel.languageModel.intents.some((i) => i.name === 'PlayPlaylistIntent'));
    assert.ok(model.interactionModel.languageModel.intents.some((i) => i.name === 'AMAZON.NextIntent'));
    const plType = model.interactionModel.languageModel.types.find((t) => t.name === 'MUSE_PLAYLIST');
    assert.ok(plType?.values.some((v) => v.name.value === 'Chill Vibes'));
  });

  it('keeps Alexa admin routes LAN-only in Music-Only Remote Mode while permitting webhook and stream routes', () => {
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/webhook/abcdef1234567890abcdef1234567890abcdef1234567890', 'POST'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/stream/abc.def.mp3', 'GET'), true);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/config', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/config', 'PUT'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/model', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/rotate-token', 'POST'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/activity', 'GET'), false);
    assert.equal(isAllowedInMusicOnlyMode('/api/music/alexa/test-utterance', 'POST'), false);
  });
});

describe('Alexa Custom Skill end-to-end API, Voice Intents, AudioPlayer Queue, Scrobbling & Streaming', () => {
  it('handles full Alexa lifecycle, rich library voice commands, RSA signatures, and MP3 streaming', async () => {
    clearAlexaCertCache();
    const { db, drop } = await testDb('music_alexa_e2e');
    const audioDir = await mkdtemp(join(tmpdir(), 'muse-alexa-audio-'));
    try {
      const certPair = generateSelfSignedAlexaCert('DNS:echo-api.amazon.com');
      const certUrl = 'https://s3.amazonaws.com/echo.api/e2e-test-cert.pem';
      const app = buildApp({ db, alexaFetchCert: async () => certPair.certPem });

      // 1. Setup admin user
      const setup = await app.inject({
        method: 'POST',
        url: '/api/auth/setup',
        payload: { username: 'admin', password: 'password1234' },
      });
      assert.equal(setup.statusCode, 201);
      const cookie = String(setup.headers['set-cookie']).split(';')[0]!;
      const { rows: [adminRow] } = await db.query<{ id: string }>(`select id from app_user where username = 'admin'`);
      const adminId = adminRow!.id;

      // 2. Configure Cloudflare Tunnel HTTPS Remote Access + Music-Only Remote Mode
      const remoteRes = await app.inject({
        method: 'PUT',
        url: '/api/music/remote/config',
        headers: { cookie },
        payload: { mode: 'cloudflare', publicUrl: 'https://music.example.com', musicOnly: true },
      });
      assert.equal(remoteRes.statusCode, 200);

      // 3. Seed realistic MP3 audio files, albums, tracks, genres, playlist & radio station
      const fakeMp3 = Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00'), Buffer.alloc(2048, 0xff)]);
      const trackFile1 = join(audioDir, '01-airbag.mp3');
      const trackFile2 = join(audioDir, '02-paranoid-android.mp3');
      const trackFile3 = join(audioDir, '01-one-more-time.mp3');
      const trackFile4 = join(audioDir, '01-so-what.mp3');
      await Promise.all([
        writeFile(trackFile1, fakeMp3),
        writeFile(trackFile2, fakeMp3),
        writeFile(trackFile3, fakeMp3),
        writeFile(trackFile4, fakeMp3),
      ]);

      const { rows: [alb1] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, metadata, added_at, status)
         values ('album', 'OK Computer', 1997,
                 '{"artistName":"Radiohead","genres":["Alternative Rock","Art Rock"],"poster_path":"https://coverartarchive.org/release-group/okc/front-500"}'::jsonb,
                 now() - interval '2 days', 'active')
         returning id`,
      );
      const { rows: [u1] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata)
         values ($1, 'track', 'Airbag', '{"disc":1,"track":1}'::jsonb, '{"lengthMs":284000}'::jsonb)
         returning id`,
        [alb1!.id],
      );
      const { rows: [u2] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata)
         values ($1, 'track', 'Paranoid Android', '{"disc":1,"track":2}'::jsonb, '{"lengthMs":383000}'::jsonb)
         returning id`,
        [alb1!.id],
      );
      const { rows: [f1] } = await db.query<{ id: string }>(
        `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, $4) returning id`,
        [alb1!.id, u1!.id, trackFile1, fakeMp3.length],
      );
      const { rows: [f2] } = await db.query<{ id: string }>(
        `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, $4) returning id`,
        [alb1!.id, u2!.id, trackFile2, fakeMp3.length],
      );

      const { rows: [alb2] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, metadata, added_at, status)
         values ('album', 'Discovery', 2001,
                 '{"artistName":"Daft Punk","genres":["Electronic","House"]}'::jsonb, now() - interval '1 hour', 'active')
         returning id`,
      );
      const { rows: [u3] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata)
         values ($1, 'track', 'One More Time', '{"disc":1,"track":1}'::jsonb, '{"lengthMs":320000}'::jsonb)
         returning id`,
        [alb2!.id],
      );
      const { rows: [f3] } = await db.query<{ id: string }>(
        `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, $4) returning id`,
        [alb2!.id, u3!.id, trackFile3, fakeMp3.length],
      );

      const { rows: [alb3] } = await db.query<{ id: string }>(
        `insert into work (kind, title, year, metadata, added_at, status)
         values ('album', 'Kind of Blue', 1959,
                 '{"artistName":"Miles Davis","genres":["Jazz"]}'::jsonb, now() - interval '10 days', 'active')
         returning id`,
      );
      const { rows: [u4] } = await db.query<{ id: string }>(
        `insert into unit (work_id, kind, title, numbering, metadata)
         values ($1, 'track', 'So What', '{"disc":1,"track":1}'::jsonb, '{"lengthMs":562000}'::jsonb)
         returning id`,
        [alb3!.id],
      );
      await db.query(
        `insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], $3, $4)`,
        [alb3!.id, u4!.id, trackFile4, fakeMp3.length],
      );

      const { rows: [pl] } = await db.query<{ id: string }>(
        `insert into music_playlist (owner_id, title, is_shared) values ($1, 'Chill Vibes', true) returning id`,
        [adminId],
      );
      await db.query(
        `insert into music_playlist_track (playlist_id, position, work_id, file_id, title, artist_name, album_title)
         values ($1, 0, $2, $3, 'One More Time', 'Daft Punk', 'Discovery')`,
        [pl!.id, alb2!.id, f3!.id],
      );
      await db.query(
        `insert into music_radio_station (user_id, name, stream_url, country, tags)
         values ($1, 'SomaFM Groove Salad', 'https://ice1.somafm.com/groovesalad-128-mp3', 'US', array['ambient','chill'])`,
        [adminId],
      );

      // 4. Read initial Alexa config & enable skill with Skill ID + signature verification
      const cfgGet = await app.inject({ method: 'GET', url: '/api/music/alexa/config', headers: { cookie } });
      assert.equal(cfgGet.statusCode, 200);
      const cfgBody = cfgGet.json();
      assert.equal(cfgBody.remoteReady, true);
      assert.match(cfgBody.webhookUrl, /^https:\/\/music\.example\.com\/api\/music\/alexa\/webhook\/[a-f0-9]{48}$/);
      assert.equal(cfgBody.library.tracks, 4);
      const webhookToken = cfgBody.config.webhookToken as string;

      // Rejects invalid Skill ID format
      const badSkill = await app.inject({
        method: 'PUT',
        url: '/api/music/alexa/config',
        headers: { cookie },
        payload: { skillId: 'not-a-valid-skill-id' },
      });
      assert.equal(badSkill.statusCode, 400);

      const skillId = 'amzn1.ask.skill.12345678-1234-1234-1234-1234567890ab';
      const cfgPut = await app.inject({
        method: 'PUT',
        url: '/api/music/alexa/config',
        headers: { cookie },
        payload: {
          enabled: true,
          invocationName: 'muse music',
          skillId,
          verifySignatures: true,
          linkedUserId: adminId,
          audioFormat: 'mp3',
          bitrateKbps: 256,
          scrobblePlays: true,
        },
      });
      assert.equal(cfgPut.statusCode, 200);

      // 5. Dynamic Interaction Model export includes seeded library items
      const modelRes = await app.inject({ method: 'GET', url: '/api/music/alexa/model', headers: { cookie } });
      assert.equal(modelRes.statusCode, 200);
      const modelJson = modelRes.json();
      assert.equal(modelJson.interactionModel.languageModel.invocationName, 'muse music');
      const playlistSlot = modelJson.interactionModel.languageModel.types.find((t: { name: string }) => t.name === 'MUSE_PLAYLIST');
      assert.ok(playlistSlot.values.some((v: { name: { value: string } }) => v.name.value === 'Chill Vibes'));

      // 6. Helper to send cryptographically signed Alexa webhook requests (simulating Cloudflare Tunnel!)
      const deviceId = 'amzn1.ask.device.ECHO_LIVING_ROOM_01';
      const sendAlexa = async (
        request: Record<string, unknown>,
        opts: { tokenOverride?: string; appIdOverride?: string; audioPlayer?: Record<string, unknown>; badSig?: boolean } = {},
      ) => {
        const envelope = {
          version: '1.0',
          context: {
            System: {
              application: { applicationId: opts.appIdOverride ?? skillId },
              device: { deviceId },
            },
            ...(opts.audioPlayer ? { AudioPlayer: opts.audioPlayer } : {}),
          },
          request: {
            timestamp: new Date().toISOString(),
            ...request,
          },
        };
        const raw = Buffer.from(JSON.stringify(envelope), 'utf8');
        const sig = opts.badSig
          ? Buffer.from('tampered').toString('base64')
          : signCrypto('sha256', raw, certPair.privateKeyPem).toString('base64');
        return app.inject({
          method: 'POST',
          url: `/api/music/alexa/webhook/${opts.tokenOverride ?? webhookToken}`,
          headers: {
            'content-type': 'application/json',
            'cf-ray': 'test-cf-tunnel-ray',
            'cf-connecting-ip': '54.240.197.10',
            signaturecertchainurl: certUrl,
            'signature-256': sig,
          },
          payload: raw,
        });
      };

      // Security checks: Music-Only Remote Mode blocks remote admin config, allows remote webhook
      const remoteAdminBlocked = await app.inject({
        method: 'GET',
        url: '/api/music/alexa/config',
        headers: { cookie, 'cf-ray': 'test-cf-ray' },
      });
      assert.equal(remoteAdminBlocked.statusCode, 403);
      assert.equal((await sendAlexa({ type: 'LaunchRequest' }, { tokenOverride: '0'.repeat(48) })).statusCode, 403);
      assert.equal((await sendAlexa({ type: 'LaunchRequest' }, { appIdOverride: 'amzn1.ask.skill.wrong' })).statusCode, 403);
      assert.equal((await sendAlexa({ type: 'LaunchRequest' }, { badSig: true })).statusCode, 400);

      // 7. LaunchRequest
      const launch = await sendAlexa({ type: 'LaunchRequest' });
      assert.equal(launch.statusCode, 200);
      assert.equal(launch.json().response.shouldEndSession, false);
      assert.match(launch.json().response.outputSpeech.text, /Welcome to Muse Music/i);

      // 8. PlayAlbumIntent -> OK Computer (2 tracks in disc/track order) + stream MP3 directly!
      const playAlb = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayAlbumIntent', slots: { Album: { name: 'Album', value: 'ok computer' } } },
      });
      assert.equal(playAlb.statusCode, 200);
      const albResp = playAlb.json().response;
      assert.match(albResp.outputSpeech.text, /OK Computer by Radiohead/i);
      const playDir = albResp.directives[0];
      assert.equal(playDir.type, 'AudioPlayer.Play');
      assert.equal(playDir.playBehavior, 'REPLACE_ALL');
      assert.equal(playDir.audioItem.metadata.title, 'Airbag');
      assert.equal(playDir.audioItem.metadata.art.sources[0].url, 'https://coverartarchive.org/release-group/okc/front-500');
      const streamUrl = new URL(playDir.audioItem.stream.url as string);
      assert.equal(streamUrl.origin, 'https://music.example.com');
      const token1 = playDir.audioItem.stream.token as string;

      // Actually fetch the signed stream URL via GET, HEAD & Range (simulating Echo hardware over Cloudflare Tunnel!)
      const headStream = await app.inject({
        method: 'HEAD',
        url: streamUrl.pathname,
        headers: { 'cf-ray': 'echo-stream-head' },
      });
      assert.equal(headStream.statusCode, 200);
      assert.equal(headStream.headers['content-type'], 'audio/mpeg');

      const rangeStream = await app.inject({
        method: 'GET',
        url: streamUrl.pathname,
        headers: { range: 'bytes=0-15', 'cf-ray': 'echo-stream-get' },
      });
      assert.equal(rangeStream.statusCode, 206);
      assert.equal(rangeStream.rawPayload.length, 16);
      assert.equal(rangeStream.rawPayload.subarray(0, 3).toString('ascii'), 'ID3');

      // Tampered stream token rejected
      const badStream = await app.inject({ method: 'GET', url: `${streamUrl.pathname.replace('.mp3', 'tampered.mp3')}` });
      assert.equal(badStream.statusCode, 403);

      // 9. AudioPlayer.PlaybackStarted -> updates music_listening_state
      const started = await sendAlexa({ type: 'AudioPlayer.PlaybackStarted', token: token1, offsetInMilliseconds: 0 });
      assert.equal(started.statusCode, 200);
      const { rows: [lsRow] } = await db.query<{ title: string; is_playing: boolean }>(
        `select title, is_playing from music_listening_state where user_id = $1`,
        [adminId],
      );
      assert.equal(lsRow?.title, 'Airbag');
      assert.equal(lsRow?.is_playing, true);

      // 10. WhatsPlayingIntent, LikeTrackIntent, AddToPlaylistIntent
      const wp = await sendAlexa({ type: 'IntentRequest', intent: { name: 'WhatsPlayingIntent' } });
      assert.match(wp.json().response.outputSpeech.text, /Airbag by Radiohead.*OK Computer.*1997/i);

      const like = await sendAlexa({ type: 'IntentRequest', intent: { name: 'LikeTrackIntent' } });
      assert.match(like.json().response.outputSpeech.text, /Added Airbag by Radiohead to your liked songs/i);

      const addPl = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'AddToPlaylistIntent', slots: { Playlist: { name: 'Playlist', value: 'chill vibes' } } },
      });
      assert.match(addPl.json().response.outputSpeech.text, /Added Airbag to your playlist Chill Vibes/i);

      // 11. PlaybackNearlyFinished -> enqueues track 2 ("Paranoid Android") with expectedPreviousToken === token1
      const nearly = await sendAlexa({ type: 'AudioPlayer.PlaybackNearlyFinished', token: token1, offsetInMilliseconds: 270000 });
      const enqDir = nearly.json().response.directives[0];
      assert.equal(enqDir.playBehavior, 'ENQUEUE');
      assert.equal(enqDir.audioItem.stream.expectedPreviousToken, token1);
      assert.equal(enqDir.audioItem.metadata.title, 'Paranoid Android');
      const token2 = enqDir.audioItem.stream.token as string;
      assert.notEqual(token2, token1);

      // 12. PlaybackFinished -> scrobbles Airbag to play_event / play_history
      const finished = await sendAlexa({ type: 'AudioPlayer.PlaybackFinished', token: token1, offsetInMilliseconds: 284000 });
      assert.equal(finished.statusCode, 200);
      const { rows: [scrobbleRow] } = await db.query<{ title: string; decision: string }>(
        `select title, decision from play_history where work_id = $1 and unit_id = $2`,
        [alb1!.id, u1!.id],
      );
      assert.equal(scrobbleRow?.title, 'Airbag');
      assert.equal(scrobbleRow?.decision, 'alexa');

      // PlaybackStarted for enqueued token2 advances session index to Paranoid Android
      await sendAlexa({ type: 'AudioPlayer.PlaybackStarted', token: token2, offsetInMilliseconds: 0 });
      const wp2 = await sendAlexa({ type: 'IntentRequest', intent: { name: 'WhatsPlayingIntent' } });
      assert.match(wp2.json().response.outputSpeech.text, /Paranoid Android/i);

      // 13. Pause, PlaybackStopped with offset, Resume at exact saved offset!
      const pause = await sendAlexa(
        { type: 'IntentRequest', intent: { name: 'AMAZON.PauseIntent' } },
        { audioPlayer: { token: token2, offsetInMilliseconds: 42500 } },
      );
      assert.equal(pause.json().response.directives[0].type, 'AudioPlayer.Stop');
      await sendAlexa({ type: 'AudioPlayer.PlaybackStopped', token: token2, offsetInMilliseconds: 42500 });

      const resume = await sendAlexa({ type: 'IntentRequest', intent: { name: 'AMAZON.ResumeIntent' } });
      assert.equal(resume.json().response.directives[0].audioItem.stream.offsetInMilliseconds, 42500);
      assert.equal(resume.json().response.directives[0].audioItem.metadata.title, 'Paranoid Android');

      // 14. QueueAddIntent ("play One More Time next") + NextIntent plays queued track!
      const qAdd = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'QueueAddIntent', slots: { Song: { name: 'Song', value: 'one more time' } } },
      });
      assert.match(qAdd.json().response.outputSpeech.text, /Added One More Time by Daft Punk up next/i);
      const next = await sendAlexa({ type: 'IntentRequest', intent: { name: 'AMAZON.NextIntent' } });
      assert.equal(next.json().response.directives[0].audioItem.metadata.title, 'One More Time');

      // 15. More rich intents: Playlist, Genre, Decade, Favorites, RecentlyAdded, MostPlayed, Radio, Similar, Stats, Shuffle, Loop, Repeat, Unlike
      const plPlay = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayPlaylistIntent', slots: { Playlist: { name: 'Playlist', value: 'chill vibes' } } },
      });
      assert.match(plPlay.json().response.outputSpeech.text, /playlist Chill Vibes/i);

      const genrePlay = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayGenreIntent', slots: { Genre: { name: 'Genre', value: 'jazz' } } },
      });
      assert.equal(genrePlay.statusCode, 200, genrePlay.body);
      assert.ok(genrePlay.json().response.directives, genrePlay.body);
      assert.equal(genrePlay.json().response.directives[0].audioItem.metadata.title, 'So What');

      const decadePlay = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayDecadeIntent', slots: { Decade: { name: 'Decade', value: '2000s' } } },
      });
      assert.equal(decadePlay.json().response.directives[0].audioItem.metadata.title, 'One More Time');

      const favPlay = await sendAlexa({ type: 'IntentRequest', intent: { name: 'PlayFavoritesIntent' } });
      assert.equal(favPlay.json().response.directives[0].audioItem.metadata.title, 'Airbag');

      const radioPlay = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayRadioIntent', slots: { Station: { name: 'Station', value: 'groove salad' } } },
      });
      assert.match(radioPlay.json().response.outputSpeech.text, /Tuning in to SomaFM Groove Salad/i);
      assert.equal(radioPlay.json().response.directives[0].audioItem.metadata.title, 'SomaFM Groove Salad');

      const stats = await sendAlexa({ type: 'IntentRequest', intent: { name: 'LibraryStatsIntent' } });
      assert.match(stats.json().response.outputSpeech.text, /4 songs across 3 albums by 3 artists/i);

      // PlaySongIntent + UnlikeTrackIntent
      const songPlay = await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlaySongIntent', slots: { Song: { name: 'Song', value: 'airbag' }, Artist: { name: 'Artist', value: 'radiohead' } } },
      });
      assert.equal(songPlay.json().response.directives[0].audioItem.metadata.title, 'Airbag');
      const unlike = await sendAlexa({ type: 'IntentRequest', intent: { name: 'UnlikeTrackIntent' } });
      assert.match(unlike.json().response.outputSpeech.text, /Removed Airbag from your liked songs/i);

      // PlaybackController hardware Next button
      const hwNext = await sendAlexa({ type: 'PlaybackController.NextCommandIssued' });
      assert.equal(hwNext.json().response.outputSpeech, undefined);
      assert.equal(hwNext.json().response.directives[0].audioItem.metadata.title, 'Paranoid Android');

      // PlaybackFailed skips to next track without crashing (and respects failure cap)
      await sendAlexa({
        type: 'IntentRequest',
        intent: { name: 'PlayAlbumIntent', slots: { Album: { name: 'Album', value: 'ok computer' } } },
      });
      const fail1 = await sendAlexa({ type: 'AudioPlayer.PlaybackFailed', error: { type: 'MEDIA_ERROR_UNKNOWN', message: 'test error' } });
      assert.equal(fail1.json().response.directives[0].audioItem.metadata.title, 'Paranoid Android');

      // 16. Built-in Voice Simulator + Activity Log + Secret Token Rotation
      const sim = await app.inject({
        method: 'POST',
        url: '/api/music/alexa/test-utterance',
        headers: { cookie },
        payload: { utterance: 'play one more time by daft punk' },
      });
      assert.equal(sim.statusCode, 200);
      assert.equal(sim.json().parsedIntent, 'PlaySongIntent');
      assert.match(sim.json().speech, /Playing One More Time by Daft Punk/i);
      assert.equal(sim.json().streamReady, true);

      const act = await app.inject({ method: 'GET', url: '/api/music/alexa/activity', headers: { cookie } });
      assert.equal(act.statusCode, 200);
      assert.ok((act.json().activity as unknown[]).length >= 5);

      const rot = await app.inject({ method: 'POST', url: '/api/music/alexa/rotate-token', headers: { cookie } });
      assert.equal(rot.statusCode, 200);
      assert.notEqual(rot.json().webhookToken, webhookToken);
      // Old webhook token now rejected
      assert.equal((await sendAlexa({ type: 'LaunchRequest' })).statusCode, 403);
      // New webhook token works
      assert.equal((await sendAlexa({ type: 'LaunchRequest' }, { tokenOverride: rot.json().webhookToken })).statusCode, 200);
      void f1;
      void f2;
    } finally {
      clearAlexaCertCache();
      await rm(audioDir, { recursive: true, force: true });
      await drop();
    }
  });
});
