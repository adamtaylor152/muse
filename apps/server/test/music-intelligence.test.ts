import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { AGGREGATOR_HEADER, aggregator, musicAggregatorPath } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';
import {
  acousticDistance,
  applyGuestDjMode,
  buildListeningPersona,
  buildSmartShuffleQueue,
  computeSonicAdventurePath,
  renderWrappedCardSvg,
  scoreVibeQuery,
  type IntelligenceTrack,
} from '../src/music-intelligence.ts';

function makeTrack(overrides: Partial<IntelligenceTrack> & { fileId: string; title: string; artist: string }): IntelligenceTrack {
  return {
    key: `file:${overrides.fileId}`,
    workId: overrides.workId ?? `w-${overrides.fileId}`,
    unitId: null,
    mbid: null,
    albumMbid: null,
    artistMbid: null,
    album: 'Test Album',
    year: 2015,
    discNumber: 1,
    trackNumber: 1,
    coverUrl: null,
    durationMs: 210_000,
    audioFormat: 'flac',
    bitDepth: 16,
    sampleRateKhz: 44.1,
    bitrateKbps: 950,
    lossless: true,
    hiRes: false,
    genres: ['indie'],
    plays: 0,
    lastPlayedAt: null,
    liked: false,
    trackLufs: -12,
    bpm: 115,
    energy: null,
    danceability: null,
    valence: null,
    sonicEmbedding: null,
    streamUrl: `/api/music/stream/${overrides.fileId}`,
    ...overrides,
  };
}

test('Aggregator client enhancements: Radio Browser path mapping & music intelligence methods', async () => {
  assert.equal(
    musicAggregatorPath(new URL('https://de1.api.radio-browser.info/json/stations/search?name=jazz')),
    '/v1/music/radio-browser/stations/search?name=jazz',
  );
  assert.equal(
    musicAggregatorPath(new URL('https://nl1.api.radio-browser.info/json/stations/search?name=jazz')),
    '/v1/music/radio-browser/stations/search?name=jazz',
  );

  const calls: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const u = String(input);
    calls.push(u);
    const headers = { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' };
    if (u.includes('/v1/music/similar/artists/')) {
      return new Response(JSON.stringify({ artistMbid: 'mbid-1', similar: [{ mbid: 'mbid-2', name: 'CHVRCHES', score: 0.92 }] }), { status: 200, headers });
    }
    if (u.includes('/v1/music/radio/directory')) {
      return new Response(JSON.stringify({ stations: [{ stationuuid: 'st-1', name: 'SomaFM Groove Salad', url_resolved: 'https://ice1.somafm.com/groovesalad-128-mp3', codec: 'MP3', bitrate: 128 }] }), { status: 200, headers });
    }
    if (u.includes('/v1/music/lyrics')) {
      return new Response(JSON.stringify({ syncedLyrics: '[00:01.00] Hello', plainLyrics: 'Hello' }), { status: 200, headers });
    }
    return new Response(JSON.stringify({ message: 'Route GET:/v1/unknown not found' }), { status: 404, headers });
  };

  const agg = aggregator('https://agg.example.test', { token: 'tok', fetch: mockFetch });
  const sim = await agg.musicSimilarArtists('mbid-1', 10);
  assert.equal(sim?.similar[0]?.name, 'CHVRCHES');
  const radio = await agg.musicRadioDirectory({ q: 'soma', limit: 5 });
  assert.equal(radio?.stations.length, 1);
  const lyr = await agg.musicLyrics({ artist: 'M83', title: 'Midnight City' });
  assert.equal(lyr?.syncedLyrics, '[00:01.00] Hello');
  assert.equal(calls.length, 3);
});

test('Milestone M5 pure algorithms: Sonic Adventure, Vibe Search, 5 Guest DJs, Smart Shuffle & Wrapped Card', () => {
  const pool: IntelligenceTrack[] = [
    makeTrack({ fileId: 't1', title: 'Rainy Nocturne', artist: 'Ambient Co', year: 1994, genres: ['ambient', 'acoustic'], trackLufs: -20, bpm: 72, energy: 0.2, valence: 0.2, plays: 0, liked: true }),
    makeTrack({ fileId: 't2', title: 'Twilight Drift', artist: 'Dreamers', year: 2002, genres: ['dream pop', 'indie'], trackLufs: -15, bpm: 98, energy: 0.48, valence: 0.45, plays: 1 }),
    makeTrack({ fileId: 't3', title: 'Neon Pulse', artist: 'Synthwave Lab', year: 2016, genres: ['synthwave', 'electronic'], trackLufs: -10, bpm: 124, energy: 0.72, valence: 0.65, plays: 4, liked: true }),
    makeTrack({ fileId: 't4', title: 'Turbo Overdrive', artist: 'Power Surge', year: 2023, genres: ['electronic', 'dance'], trackLufs: -7, bpm: 146, energy: 0.94, valence: 0.85, plays: 12, hiRes: true }),
    makeTrack({ fileId: 't5', title: 'Turbo Encore', artist: 'Power Surge', workId: 'w-t4', discNumber: 1, trackNumber: 2, year: 2023, genres: ['electronic', 'dance'], trackLufs: -7.5, bpm: 144, energy: 0.9, valence: 0.82, plays: 2 }),
    makeTrack({ fileId: 't6', title: 'Quiet Interlude', artist: 'Ambient Co', workId: 'w-t1', discNumber: 1, trackNumber: 2, year: 1994, genres: ['ambient'], trackLufs: -21, bpm: 70, energy: 0.18, valence: 0.25, plays: 0 }),
  ];

  // Distance sanity
  assert.ok(acousticDistance(pool[0]!, pool[5]!) < acousticDistance(pool[0]!, pool[3]!));

  // Sonic Adventure interpolates cleanly from quiet t1 → high-energy t4
  const adventure = computeSonicAdventurePath(pool, 't1', 't4', 4);
  assert.equal(adventure.length, 4);
  assert.equal(adventure[0]!.fileId, 't1');
  assert.equal(adventure[3]!.fileId, 't4');

  // Vibe search distinguishes moody rainy vs high energy workout using symmetric prompts
  const moodyScore = scoreVibeQuery('moody rainy ambient', pool[0]!);
  const workoutOnMoody = scoreVibeQuery('high energy workout', pool[0]!);
  const workoutOnTurbo = scoreVibeQuery('high energy workout', pool[3]!);
  assert.ok(moodyScore.score > workoutOnMoody.score);
  assert.ok(workoutOnTurbo.score > workoutOnMoody.score);

  // Guest DJ modes
  const timeMachine = applyGuestDjMode('time_machine', pool, { limit: 6 });
  assert.equal(timeMachine[0]!.year, 1994);
  assert.equal(timeMachine[timeMachine.length - 1]!.year, 2023);

  const twofer = applyGuestDjMode('twofer', pool, { limit: 4 });
  assert.equal(twofer[0]!.artist, twofer[1]!.artist);

  const contiguous = applyGuestDjMode('contiguous', pool, { limit: 4 });
  assert.equal(contiguous[0]!.workId, contiguous[1]!.workId);

  const deepCuts = applyGuestDjMode('deep_cuts', pool, { limit: 4 });
  assert.equal(deepCuts.length, 4);

  const stretch = applyGuestDjMode('stretch', pool, { limit: 5, seedTrackId: 't1' });
  assert.equal(stretch[0]!.fileId, 't1');

  // Smart Shuffle with Discovery Injections
  const shuffled = buildSmartShuffleQueue(pool, {
    limit: 8,
    injectEvery: 4,
    discoveryInjections: [{ title: 'New Horizon', artist: 'Unowned Band', previewUrl: 'https://preview.test/1.m4a' }],
  });
  assert.ok(shuffled.some((t) => t.isDiscoveryInjection && t.artist === 'Unowned Band'));

  // Persona + SVG Card XML escaping
  const persona = buildListeningPersona({ losslessPct: 88, hiResPct: 45, peakHour: 23, uniqueArtists: 40, totalPlays: 100 });
  assert.equal(persona.title, 'Hi-Res Studio Purist');
  const svg = renderWrappedCardSvg({
    periodLabel: '2026',
    personaTitle: persona.title,
    personaTagline: persona.tagline,
    totalMinutes: 4200,
    totalPlays: 1200,
    uniqueArtists: 40,
    losslessPct: 88,
    hiResPct: 45,
    topArtists: [{ name: 'Sigur & Ros <Live>', plays: 99 }],
    topTracks: [{ title: 'Track "1"', artist: 'Sigur & Ros', plays: 33 }],
  });
  assert.ok(svg.startsWith('<?xml version="1.0"'));
  assert.ok(svg.includes('Sigur &amp; Ros &lt;Live&gt;'));
});

const url = process.env.DATABASE_URL;

test('Milestone M5 integration: Radio, Autoplay, Guest DJs, Smart Shuffle, Sonic Adventure, Vibe, Mixes & Wrapped', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_m5_${process.pid}_${Date.now()}`;
  let schemaCreated = false;
  let pool: pg.Pool | undefined;
  let dir: string | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  try {
    const adminClient = new pg.Client({ connectionString: url });
    await adminClient.connect();
    try {
      await adminClient.query(`create schema ${schema}`);
      schemaCreated = true;
    } finally {
      await adminClient.end();
    }

    const sep = url!.includes('?') ? '&' : '?';
    const dbPool = new pg.Pool({ connectionString: `${url}${sep}options=-csearch_path=${schema},public` });
    pool = dbPool;
    dir = await mkdtemp(join(tmpdir(), 'muse-m5-'));
    const c = await dbPool.connect();
    try {
      await migrate(c);
    } finally {
      c.release();
    }

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      const headers = { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' };
      if (u.includes('/v1/music/similar/artists/')) {
        return new Response(JSON.stringify({ artistMbid: 'art-1', similar: [{ mbid: 'art-new', name: 'Tycho', score: 0.95 }] }), { status: 200, headers });
      }
      if (u.includes('/v1/music/radio/directory')) {
        return new Response(JSON.stringify({ stations: [{ stationuuid: 'agg-st-1', name: 'Aggregator Jazz FM', url_resolved: 'https://jazz.example.com/stream.mp3', codec: 'MP3', bitrate: 192 }] }), { status: 200, headers });
      }
      if (u.includes('itunes.apple.com/search') || u.includes('/v1/music/preview')) {
        return new Response(JSON.stringify({ results: [{ trackName: 'Awake', collectionName: 'Awake', previewUrl: 'https://audio.example.com/awake.m4a', artworkUrl100: 'https://img.example.com/100x100.jpg' }] }), { status: 200, headers });
      }
      return new Response('{}', { status: 404, headers });
    };

    const agg = aggregator('https://agg.example.test', { token: 'test-tok', fetch: mockFetch });
    const server = await buildApp({ db: dbPool, images: dir, aggregator: agg, fetch: mockFetch });
    app = server;

    // Seed 3 albums + 4 tracks with audio_analysis & play_history
    const tracksMeta = [
      { album: 'Quiet Nights', artist: 'M83', artistMbid: 'art-1', year: 1996, genres: ['ambient', 'electronic'], title: 'Rainy Prelude', lufs: -19, bpm: 78, file: 't1.flac', hires: false },
      { album: 'Midnight City', artist: 'M83', artistMbid: 'art-1', year: 2011, genres: ['synthwave', 'electronic'], title: 'Midnight City', lufs: -11, bpm: 105, file: 't2.flac', hires: true },
      { album: 'Midnight City', artist: 'M83', artistMbid: 'art-1', year: 2011, genres: ['synthwave', 'electronic'], title: 'Outro', lufs: -13, bpm: 100, file: 't3.flac', hires: true },
      { album: 'Turbo Run', artist: 'Daft Punk', artistMbid: 'art-2', year: 2022, genres: ['dance', 'electronic'], title: 'Hyperdrive', lufs: -7.5, bpm: 140, file: 't4.flac', hires: false },
    ];
    const fileIds: string[] = [];
    const albumWorkIds = new Map<string, string>();
    for (let i = 0; i < tracksMeta.length; i++) {
      const m = tracksMeta[i]!;
      let workId = albumWorkIds.get(m.album);
      if (!workId) {
        const w = await dbPool.query<{ id: string }>(
          `insert into work (kind, title, year, status, added_at, metadata) values ('album', $1, $2, 'active', now(), $3) returning id`,
          [m.album, m.year, JSON.stringify({ artistName: m.artist, artistMbid: m.artistMbid, genres: m.genres })],
        );
        workId = w.rows[0]!.id;
        albumWorkIds.set(m.album, workId);
      }
      const u = await dbPool.query<{ id: string }>(
        `insert into unit (work_id, kind, numbering, title, metadata) values ($1, 'track', $2, $3, $4) returning id`,
        [workId, JSON.stringify({ disc: 1, track: i + 1 }), m.title, JSON.stringify({ lengthMs: 240_000 })],
      );
      const p = join(dir, m.file);
      await writeFile(p, Buffer.from('fLaC0000'));
      const f = await dbPool.query<{ id: string }>(
        `insert into file (work_id, unit_ids, path, size, facts) values ($1, array[$2::uuid], $3, 1024, $4) returning id`,
        [workId, u.rows[0]!.id, p, JSON.stringify({ mediaInfo: { musicFormat: 'flac', audioBitDepth: m.hires ? 24 : 16, audioSampleRateKhz: m.hires ? 96 : 44.1 } })],
      );
      const fid: string = f.rows[0]!.id;
      fileIds.push(fid);
      await dbPool.query(
        `insert into audio_analysis (file_id, track_lufs, bpm, duration_sec) values ($1, $2, $3, 240)`,
        [fid, m.lufs, m.bpm],
      );
      const scr: { statusCode: number } = await server.inject({
        method: 'POST',
        url: '/api/music/scrobble-play',
        payload: { fileId: fid, listenedMs: 240_000, durationMs: 240_000 },
      });
      assert.equal(scr.statusCode, 200);
    }

    // 1. Backfill acoustic vectors
    const bf = await server.inject({ method: 'POST', url: '/api/music/sonic/backfill' });
    assert.equal(bf.statusCode, 200);
    assert.equal(bf.json<{ updated: number }>().updated, 4);

    // 2. Seed Radio & Infinite Autoplay
    const radioRes = await server.inject({ method: 'POST', url: '/api/music/radio/seed', payload: { kind: 'track', seedId: fileIds[0], limit: 10 } });
    assert.equal(radioRes.statusCode, 200);
    assert.ok(radioRes.json<{ tracks: unknown[] }>().tracks.length >= 2);

    const autoRes = await server.inject({ method: 'POST', url: '/api/music/autoplay/next', payload: { seedFileId: fileIds[0], recentFileIds: [fileIds[0]], limit: 5 } });
    assert.equal(autoRes.statusCode, 200);
    assert.ok(autoRes.json<{ tracks: unknown[] }>().tracks.length >= 2);

    // 3. Guest DJ + Smart Shuffle with Discovery Injection
    const djRes = await server.inject({ method: 'POST', url: '/api/music/dj/session', payload: { mode: 'twofer', limit: 10 } });
    assert.equal(djRes.statusCode, 200);
    assert.equal(djRes.json<{ mode: string }>().mode, 'twofer');

    const smartRes = await server.inject({ method: 'POST', url: '/api/music/dj/smart-shuffle', payload: { injectDiscovery: true, limit: 10 } });
    assert.equal(smartRes.statusCode, 200);
    const smartBody = smartRes.json<{ injectedCount: number; tracks: { artist: string; isDiscoveryInjection?: boolean }[] }>();
    assert.ok(smartBody.injectedCount >= 1);
    assert.ok(smartBody.tracks.some((t) => t.isDiscoveryInjection && t.artist === 'Tycho'));

    // 4. Sonic Adventure & Vibe Search
    const advRes = await server.inject({ method: 'POST', url: '/api/music/sonic/adventure', payload: { startFileId: fileIds[0], endFileId: fileIds[3], steps: 4 } });
    assert.equal(advRes.statusCode, 200);
    assert.equal(advRes.json<{ steps: number }>().steps, 4);

    const vibeRes = await server.inject({ method: 'POST', url: '/api/music/sonic/vibe', payload: { query: 'high energy electronic', limit: 10 } });
    assert.equal(vibeRes.statusCode, 200);
    assert.equal(vibeRes.json<{ tier: string }>().tier, 'builtin');

    // 5. Expanded Mixes & Muse Wrapped + SVG Card
    const mixesRes = await server.inject({ method: 'GET', url: '/api/music/mixes/expanded' });
    assert.equal(mixesRes.statusCode, 200);
    assert.ok(mixesRes.json<{ mixes: unknown[] }>().mixes.length >= 2);

    const wrappedRes = await server.inject({ method: 'GET', url: '/api/music/wrapped?period=all' });
    assert.equal(wrappedRes.statusCode, 200);
    const wrapped = wrappedRes.json<{ summary: { totalPlays: number }; audioPride: { losslessPct: number; hiResPct: number } }>();
    assert.equal(wrapped.summary.totalPlays, 4);
    assert.equal(wrapped.audioPride.losslessPct, 100);
    assert.equal(wrapped.audioPride.hiResPct, 50);

    const cardRes = await server.inject({ method: 'GET', url: '/api/music/wrapped/card.svg?period=all' });
    assert.equal(cardRes.statusCode, 200);
    assert.ok(cardRes.headers['content-type']?.includes('image/svg+xml'));
    assert.ok(cardRes.body.includes('MUSE MUSIC WRAPPED'));

    // 6. Radio Search routes through Aggregator cache first!
    const radioAggRes = await server.inject({ method: 'GET', url: '/api/music/radio/search?q=jazz' });
    assert.equal(radioAggRes.statusCode, 200);
    assert.equal(radioAggRes.json<{ stations: { name: string }[] }>().stations[0]?.name, 'Aggregator Jazz FM');
  } finally {
    await app?.close();
    await pool?.end();
    if (schemaCreated && url) {
      const cleanup = new pg.Client({ connectionString: url });
      await cleanup.connect();
      try {
        await cleanup.query(`drop schema if exists ${schema} cascade`);
      } finally {
        await cleanup.end();
      }
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});
