import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.ts';
import { testDb } from './db.ts';

test('MUSE prefers shared aggregator Music Studio routes (/v1/music/lyrics, /features, /banners) before upstream fallback', async () => {
  const { db, drop } = await testDb('agg_music_studio_wiring');
  const calls: string[] = [];
  try {
    const mbid = '11111111-2222-3333-4444-555555555555';
    const aggHeaders = { 'content-type': 'application/json', 'x-muse-aggregator': '1' };
    const app = buildApp({
      db,
      aggregator: 'https://agg.example.test',
      fetch: async (url) => {
        const u = String(url);
        calls.push(u);
        if (u.startsWith('https://agg.example.test/v1/music/lyrics')) {
          return new Response(JSON.stringify({
            found: true,
            instrumental: false,
            syncedLyrics: '[00:05.00]<00:05.00>One <00:05.50>more time',
            plainLyrics: 'One more time',
            hasWordTiming: true,
          }), { status: 200, headers: aggHeaders });
        }
        if (u === `https://agg.example.test/v1/music/features/${mbid}`) {
          return new Response(JSON.stringify({
            mbid,
            found: true,
            bpm: 123.5,
            key: 'D',
            scale: 'major',
            replayGainDb: -6.2,
            loudnessDb: 0.88,
          }), { status: 200, headers: aggHeaders });
        }
        if (u === `https://agg.example.test/v1/music/banners/${mbid}`) {
          return new Response(JSON.stringify({
            mbid,
            banner: 'https://img.ajtaylor.net/img/aa/banner.jpg',
            background: 'https://img.ajtaylor.net/img/bb/bg.jpg',
            logo: 'https://img.ajtaylor.net/img/cc/logo.png',
            thumb: null,
            backgrounds: ['https://img.ajtaylor.net/img/bb/bg.jpg'],
          }), { status: 200, headers: aggHeaders });
        }
        return new Response('{}', { status: 404 });
      },
    });

    const lyr = await app.inject({ method: 'GET', url: '/api/music/lyrics?artist=Daft+Punk&title=One+More+Time' });
    assert.equal(lyr.statusCode, 200);
    assert.equal(lyr.json().found, true);
    assert.equal(lyr.json().hasWordSync, true);
    assert.equal(lyr.json().source, 'aggregator');

    const feat = await app.inject({ method: 'GET', url: `/api/music/features/${mbid}` });
    assert.equal(feat.statusCode, 200);
    assert.equal(feat.json().bpm, 123.5);
    assert.equal(feat.json().replayGainDb, -6.2);

    const ban = await app.inject({ method: 'GET', url: `/api/music/banners/${mbid}` });
    assert.equal(ban.statusCode, 200);
    assert.equal(ban.json().banner, 'https://img.ajtaylor.net/img/aa/banner.jpg');

    // Confirm lrclib.net was NEVER called directly because the aggregator answered
    assert.equal(calls.some((u) => u.includes('lrclib.net')), false);
    await app.close();
  } finally {
    await drop();
  }
});
