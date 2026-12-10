// Track 1 integration tests: MUSE client wired into Aggregator v2/v3 endpoints
// (artist-art, 1-call assembled hero pages, popular music, genre/decade charts, anime map, /api/img?w=&fallback=, and admin ops).
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { aggregator, AGGREGATOR_HEADER } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { migrate } from '../src/migrate.ts';

const url = process.env.DATABASE_URL;
const skip = !url && 'DATABASE_URL not set';
let db: pg.Pool;
let schema = '';
let imgDir = '';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const ART_1 = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const ART_2 = '056e4f3e-d505-4dad-8ec1-d04f521cbb56';
const RG_1 = 'b1392450-e666-3926-a536-22c65f834433';
const REC_1 = '384417ad-8ba4-4709-a7d0-9dd293c8545e';

before(async () => {
  imgDir = await mkdtemp(join(tmpdir(), 'muse-t1-img-'));
  if (!url) return;
  schema = `test_t1_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`create schema ${schema}`);
  await admin.end();
  db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  try { await migrate(c); } finally { c.release(); }
});

after(async () => {
  await rm(imgDir, { recursive: true, force: true });
  if (!db) return;
  await db.end();
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`drop schema if exists ${schema} cascade`);
  await admin.end();
});

test('Track 1: MUSE client consumes assembled hero pages, artist-art, popular music, genre/decade charts, anime map, img ?w=&fallback= & admin stats', { skip }, async () => {
  const aggCalls: string[] = [];
  const aggFetch: typeof fetch = (async (input, init) => {
    const u = new URL(String(input));
    aggCalls.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });

    if (u.pathname === '/v1/music/artist-art') {
      return okJson({ art: { [ART_2]: 'https://thumb.wikimedia.org/daft.jpg' } });
    }
    if (u.pathname === `/v1/music/artist/${ART_1}`) {
      return okJson({
        mbid: ART_1, name: 'Radiohead', sortName: 'Radiohead', type: 'Group', country: 'GB',
        genres: ['Alternative Rock'], rating: 9.0, ratingVotes: 200, overview: 'English rock band.',
        image: 'https://thumb.wikimedia.org/radiohead.jpg',
        releaseGroups: [{ mbid: RG_1, title: 'OK Computer', primaryType: 'Album', secondaryTypes: [], firstReleaseDate: '1997-05-21' }],
        topTracks: [{ mbid: REC_1, title: 'Paranoid Android', artistName: 'Radiohead', albumTitle: 'OK Computer', albumMbid: RG_1, lengthMs: 383000, listenCount: 12000 }],
        similar: [{ mbid: ART_2, title: 'Daft Punk', coverUrl: null }],
      });
    }
    if (u.pathname === `/v1/music/album/${RG_1}`) {
      return okJson({
        mbid: RG_1, title: 'OK Computer', artistName: 'Radiohead', artistMbid: ART_1,
        primaryType: 'Album', secondaryTypes: [], firstReleaseDate: '1997-05-21',
        genres: ['Alternative Rock'], rating: 9.4, ratingVotes: 300, overview: 'Classic 1997 album.',
        coverUrl: `https://coverartarchive.org/release-group/${RG_1}/front-500`,
        tracks: [{ disc: 1, number: '1', position: 1, title: 'Airbag', lengthMs: 284000, recordingMbid: REC_1 }],
        similar: [{ mbid: ART_2, title: 'Daft Punk', coverUrl: null }],
      });
    }
    if (u.pathname === `/v1/music/track/${REC_1}`) {
      return okJson({
        mbid: REC_1, title: 'Paranoid Android', artistName: 'Radiohead', artistMbid: ART_1,
        albumTitle: 'OK Computer', albumMbid: RG_1, lengthMs: 383000, firstReleaseDate: '1997-05-21',
        credits: [{ role: 'producer', artistMbid: ART_2, artistName: 'Nigel Godrich' }],
      });
    }
    if (u.pathname === '/v1/popular') {
      return okJson({ kind: 'album', days: 7, items: [{ kind: 'album', mbid: RG_1, installs: 42, title: 'OK Computer', artistName: 'Radiohead', coverUrl: `https://coverartarchive.org/release-group/${RG_1}/front-500` }] });
    }
    if (u.pathname === '/v1/music/genre/Electronic') {
      return okJson({ genre: 'Electronic', albums: [{ mbid: RG_1, title: 'Discovery', artistName: 'Daft Punk', year: 2001 }], artists: [{ mbid: ART_2, title: 'Daft Punk', coverUrl: null }] });
    }
    if (u.pathname === '/v1/music/decades/1990s') {
      return okJson({ decade: '1990s', startYear: 1990, endYear: 1999, albums: [{ mbid: RG_1, title: 'OK Computer', artistName: 'Radiohead', year: 1997 }] });
    }
    if (u.pathname === '/v1/anime/map/mal/1') {
      return okJson({ provider: 'mal', id: '1', matches: [{ type: 'TV', anidb: 23, tvdb: 76885, tmdb: 30991, mal: 1 }] });
    }
    if (u.pathname === '/v1/img') {
      const target = u.searchParams.get('u') ?? '';
      if (target.includes('missing.jpg')) return new Response('', { status: 404, headers: { [AGGREGATOR_HEADER]: '1' } });
      return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg', [AGGREGATOR_HEADER]: '1' } });
    }
    if (u.pathname === '/v1/admin/stats') {
      assert.equal((init?.headers as Record<string, string>)?.authorization, 'Bearer test-adm');
      return okJson({ uptimeSec: 120, memoryMb: { rss: 80, heapUsed: 40 }, providers: {}, apiCache: [], artistArt: { wikimedia: 5 }, images: { files: 10, bytes: 1024 }, installs: { activeToday: 2, active7d: 5, flagged: 0, revoked: 0 }, jobs: {} });
    }
    if (u.pathname === '/v1/admin/refresh') {
      assert.equal(init?.method, 'POST');
      assert.equal((init?.headers as Record<string, string>)?.authorization, 'Bearer test-adm');
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { target?: string };
      assert.equal(parsed.target, 'music');
      return okJson({ ok: true, target: 'music', results: { music: { lists: 8 } } });
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json', [AGGREGATOR_HEADER]: '1' } });
  }) as typeof fetch;

  const prevAdm = process.env.MUSE_AGGREGATOR_ADMIN_TOKEN;
  process.env.MUSE_AGGREGATOR_ADMIN_TOKEN = 'test-adm';
  const agg = aggregator('https://api.ajtaylor.net', { token: 'inst-tok', fetch: aggFetch });
  const app = buildApp({ db, aggregator: agg, fetch: aggFetch, images: imgDir });

  try {
    // 1. 1-call assembled Artist Hero + artist-art enrichment on similar artists
    const art = (await app.inject({ url: `/api/music/artist/${ART_1}` })).json();
    assert.equal(art.name, 'Radiohead');
    assert.equal(art.topTracks[0].title, 'Paranoid Android');
    assert.equal(art.similar[0].coverUrl, 'https://thumb.wikimedia.org/daft.jpg', 'similar artist enriched via /v1/music/artist-art');

    // 2. 1-call assembled Album & Track Hero pages
    const alb = (await app.inject({ url: `/api/music/album/${RG_1}` })).json();
    assert.equal(alb.title, 'OK Computer');
    assert.equal(alb.tracks[0].title, 'Airbag');
    assert.equal(alb.similarArtists[0].coverUrl, 'https://thumb.wikimedia.org/daft.jpg');

    const trk = (await app.inject({ url: `/api/music/track/${REC_1}` })).json();
    assert.equal(trk.title, 'Paranoid Android');
    assert.equal(trk.credits[0].artistName, 'Nigel Godrich');
    assert.equal(trk.credits[0].artistMbid, ART_2);

    // 3. Popular music, popularity-ranked genre & decade charts
    const pop = (await app.inject({ url: '/api/popular/music?kind=album&days=7' })).json();
    assert.equal(pop.items[0].title, 'OK Computer');
    assert.equal(pop.items[0].listenCount, 42);

    const gen = (await app.inject({ url: '/api/music/genre/Electronic' })).json();
    assert.equal(gen.albums[0].title, 'Discovery');
    assert.equal(gen.artists[0].coverUrl, 'https://thumb.wikimedia.org/daft.jpg');

    const dec = (await app.inject({ url: '/api/music/decades/1990s' })).json();
    assert.equal(dec.albums[0].title, 'OK Computer');

    // 4. Anime crosswalk
    const anime = (await app.inject({ url: '/api/anime/map/mal/1' })).json();
    assert.equal(anime.matches[0].tmdb, 30991);

    // 5. /api/img?w=250&fallback=... rewrites width & falls back when primary 404s
    const imgRes = await app.inject({
      url: `/api/img?w=250&u=${encodeURIComponent('https://coverartarchive.org/release/abc/missing.jpg')}&fallback=${encodeURIComponent(`https://coverartarchive.org/release-group/${RG_1}/front-500`)}`,
    });
    assert.equal(imgRes.statusCode, 200);
    assert.ok(aggCalls.some((c) => c.includes('front-250')), 'fallback URL rewritten to native 250px thumbnail');

    // 6. Admin aggregator ops endpoints
    const stats = (await app.inject({ url: '/api/system/aggregator' })).json();
    assert.equal(stats.configured, true);
    assert.equal(stats.stats.artistArt.wikimedia, 5);
    const ref = (await app.inject({ method: 'POST', url: '/api/system/aggregator/refresh', payload: { target: 'music' } })).json();
    assert.equal(ref.ok, true);
  } finally {
    if (prevAdm === undefined) delete process.env.MUSE_AGGREGATOR_ADMIN_TOKEN;
    else process.env.MUSE_AGGREGATOR_ADMIN_TOKEN = prevAdm;
    await app.close();
  }
});
