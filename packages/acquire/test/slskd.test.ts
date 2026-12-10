import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { encodeSlskdUrl, SlskdClient, SlskdIndexer } from '../src/index.ts';

test('SlskdIndexer preserves artist path evidence for tracks & albums without inventing unverified artists', async () => {
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v0/searches' && init?.method === 'POST') {
      return Response.json({
        id: 's1',
        isComplete: true,
        responses: [
          {
            username: 'peer1',
            fileCount: 2,
            hasFreeUploadSlot: true,
            files: [
              { filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 35_000_000, bitDepth: 24 },
              { filename: 'Music/Wrong Artist/Neon Coast/01 Night Drive.flac', size: 35_000_000, bitDepth: 16 },
            ],
          },
        ],
      });
    }
    return new Response('', { status: 204 });
  }) as typeof fetch;

  const idx = new SlskdIndexer({ url: 'http://slskd.local', fetch: fetchImpl });

  const trackHits = await idx.search({ type: 'music', q: 'Echo Bay Night Drive', artist: 'Echo Bay' });
  assert.ok(trackHits[0]!.title.includes('Echo Bay'), `expected artist in track title: ${trackHits[0]!.title}`);
  assert.ok(trackHits[0]!.title.includes('Night Drive'));
  const wrongTrack = trackHits.find((h) => h.title.includes('Wrong Artist'));
  assert.ok(wrongTrack && !wrongTrack.title.includes('Echo Bay'), 'must not inject requested artist into unverified peer path');

  const albumHits = await idx.search({ type: 'music', q: 'Echo Bay Neon Coast', artist: 'Echo Bay', album: 'Neon Coast' });
  const goodAlbum = albumHits.find((h) => h.title.includes('Echo Bay'));
  assert.ok(goodAlbum && goodAlbum.title.includes('Neon Coast'), `expected artist & album in album title: ${albumHits.map((h) => h.title).join('; ')}`);
  const wrongAlbum = albumHits.find((h) => h.title.includes('Wrong Artist'));
  assert.ok(wrongAlbum && !wrongAlbum.title.includes('Echo Bay'));
});

test('SlskdIndexer selects exact track match beyond position 3 while keeping 3-file cap for unmatched', async () => {
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v0/searches' && init?.method === 'POST') {
      return Response.json({
        id: 's2',
        isComplete: true,
        responses: [
          {
            username: 'peer1',
            fileCount: 5,
            files: [
              { filename: 'Music/Echo Bay/Neon Coast/01 Intro.flac', size: 10_000_000 },
              { filename: 'Music/Echo Bay/Neon Coast/02 Dawn.flac', size: 10_000_000 },
              { filename: 'Music/Echo Bay/Neon Coast/03 Dusk.flac', size: 10_000_000 },
              { filename: 'Music/Echo Bay/Neon Coast/04 Night Drive.flac', size: 30_000_000 },
              { filename: 'Music/Echo Bay/Neon Coast/05 Outro.flac', size: 10_000_000 },
            ],
          },
          {
            username: 'peer2',
            fileCount: 5,
            files: [
              { filename: 'Music/Other/Album/01 A.flac', size: 10_000_000 },
              { filename: 'Music/Other/Album/02 B.flac', size: 10_000_000 },
              { filename: 'Music/Other/Album/03 C.flac', size: 10_000_000 },
              { filename: 'Music/Other/Album/04 D.flac', size: 10_000_000 },
              { filename: 'Music/Other/Album/05 E.flac', size: 10_000_000 },
            ],
          },
        ],
      });
    }
    return new Response('', { status: 204 });
  }) as typeof fetch;

  const idx = new SlskdIndexer({ url: 'http://slskd.local', fetch: fetchImpl });
  const hits = await idx.search({ type: 'music', q: 'Echo Bay Night Drive', artist: 'Echo Bay' });
  const p1 = hits.filter((h) => h.title.includes('@peer1'));
  assert.ok(p1.some((h) => h.title.includes('04 Night Drive')), 'position-4 exact match must not be dropped');
  assert.ok(p1[0]!.title.includes('04 Night Drive'), 'exact match should rank first');
  const p2 = hits.filter((h) => h.title.includes('@peer2'));
  assert.equal(p2.length, 3, 'unmatched candidates still capped at 3 per peer');
});

test('SlskdIndexer propagates poll failures while still cleaning up search in finally', async () => {
  let deleted = false;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v0/searches' && init?.method === 'POST') {
      return Response.json({ id: 's-err', isComplete: false, responses: [] });
    }
    if (u.pathname === '/api/v0/searches/s-err' && init?.method === 'DELETE') {
      deleted = true;
      return new Response('', { status: 204 });
    }
    if (u.pathname === '/api/v0/searches/s-err') {
      return new Response('unavailable', { status: 503 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const idx = new SlskdIndexer({ url: 'http://slskd.local', fetch: fetchImpl, searchWaitMs: 120 });
  await assert.rejects(() => idx.search({ type: 'music', q: 'Echo Bay Night Drive' }), /HTTP 503/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(deleted, true, 'search cleanup DELETE should still run in finally');
});

test('SlskdIndexer enforces searchWaitMs deadline on in-flight poll and preserves partial results', async () => {
  let polls = 0;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/v0/searches' && init?.method === 'POST') {
      return Response.json({
        id: 's-slow',
        isComplete: false,
        responses: [{ username: 'peer1', fileCount: 1, files: [{ filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 20_000_000 }] }],
      });
    }
    if (u.pathname === '/api/v0/searches/s-slow' && init?.method === 'DELETE') {
      return new Response('', { status: 204 });
    }
    if (u.pathname === '/api/v0/searches/s-slow') {
      polls++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new DOMException('Aborted', 'AbortError')));
      });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const idx = new SlskdIndexer({ url: 'http://slskd.local', fetch: fetchImpl, searchWaitMs: 80 });
  const t0 = Date.now();
  const hits = await idx.search({ type: 'music', q: 'Echo Bay Night Drive', artist: 'Echo Bay' });
  const elapsed = Date.now() - t0;
  assert.equal(polls, 1);
  assert.ok(elapsed < 400, `in-flight poll should abort near searchWaitMs, took ${elapsed}ms`);
  assert.equal(hits.length, 1, 'partial results preserved on normal search deadline expiry');
});

test('SlskdClient maps failed composite states as failed, keeps stable IDs, avoids doubled album paths, rejects paused, and checks remove status', async () => {
  let downloadsPayload: unknown[] = [];
  let deleteStatus = 204;
  let lookupStatus = 200;
  let postCalled = false;

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.pathname.startsWith('/api/v0/transfers/downloads/vinylpeer/') && init?.method === 'DELETE') {
      return new Response('', { status: deleteStatus });
    }
    if (u.pathname === '/api/v0/transfers/downloads/vinylpeer' && init?.method === 'POST') {
      postCalled = true;
      return new Response('', { status: 201 });
    }
    if (u.pathname === '/api/v0/transfers/downloads/vinylpeer') {
      if (lookupStatus !== 200) return new Response('err', { status: lookupStatus });
      return Response.json((downloadsPayload as { username: string }[]).find((x) => x.username === 'vinylpeer') ?? {});
    }
    if (u.pathname === '/api/v0/transfers/downloads') {
      return Response.json(downloadsPayload);
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  const client = new SlskdClient({ url: 'http://slskd.local', fetch: fetchImpl });

  // #91: paused enqueue rejected before calling send
  const f1Url = encodeSlskdUrl('vinylpeer', [{ filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 30_000_000 }]);
  await assert.rejects(() => client.add({ url: f1Url, paused: true }), /does not support adding downloads paused/i);
  assert.equal(postCalled, false);

  // #44: single-file grab ID remains stable when a second file from the same peer directory joins the group
  const g1 = await client.add({ url: f1Url });
  const f2Url = encodeSlskdUrl('vinylpeer', [{ filename: 'Music/Echo Bay/Neon Coast/02 Harbor Lights.flac', size: 28_000_000 }]);
  const g2 = await client.add({ url: f2Url });
  const albumUrl = encodeSlskdUrl('vinylpeer', [
    { filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 30_000_000 },
    { filename: 'Music/Echo Bay/Neon Coast/02 Harbor Lights.flac', size: 28_000_000 },
  ]);
  const gAlbum = await client.add({ url: albumUrl });

  downloadsPayload = [{
    username: 'vinylpeer',
    directories: [{
      directory: 'Music/Echo Bay/Neon Coast',
      files: [
        { id: 't1', filename: 'Music/Echo Bay/Neon Coast/01 Night Drive.flac', size: 30_000_000, bytesTransferred: 30_000_000, state: 'Completed, Succeeded' },
        { id: 't2', filename: 'Music/Echo Bay/Neon Coast/02 Harbor Lights.flac', size: 28_000_000, bytesTransferred: 5_000_000, state: 'Completed, Errored', exception: 'Transfer failed' },
      ],
    }],
  }];

  const items = await client.list();
  const item1 = items.find((i) => i.id === g1.id);
  const item2 = items.find((i) => i.id === g2.id);
  const itemAlbum = items.find((i) => i.id === gAlbum.id);

  assert.ok(item1, 'first single-file grab must still match after second file joins same directory');
  assert.equal(item1!.state, 'completed');
  assert.equal(join(item1!.savePath!, item1!.name).replace(/\\/g, '/'), 'Music/Echo Bay/Neon Coast/01 Night Drive.flac');

  // #43: Completed, Errored must map to failed (not completed)
  assert.ok(item2, 'second single-file grab must match');
  assert.equal(item2!.state, 'failed');

  // #45: multi-file album savePath must be parent folder so join(savePath, name) does not double folder name
  assert.ok(itemAlbum, 'multi-file album grab must match directory entry');
  assert.equal(itemAlbum!.state, 'failed');
  assert.equal(itemAlbum!.savePath, 'Music/Echo Bay');
  assert.equal(itemAlbum!.name, 'Neon Coast');
  assert.equal(join(itemAlbum!.savePath!, itemAlbum!.name).replace(/\\/g, '/'), 'Music/Echo Bay/Neon Coast');

  // #42: remove propagates HTTP 503 on DELETE and lookup, ignores 404
  deleteStatus = 503;
  await assert.rejects(() => client.remove(g1.id), /HTTP 503/);

  deleteStatus = 404;
  await client.remove(g1.id); // confirmed absent -> ok

  lookupStatus = 503;
  await assert.rejects(() => client.remove(g1.id), /HTTP 503/);

  lookupStatus = 404;
  await client.remove(g1.id); // confirmed absent -> ok
});
