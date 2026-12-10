import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { migrate } from '../src/migrate.ts';

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

const url = process.env.DATABASE_URL;

test('Collaborative playlists, share links, permissions, and live listening presence', { skip: !url && 'DATABASE_URL not set' }, async () => {
  const schema = `test_msoc_${process.pid}_${Date.now()}`;
  const adminPool = new pg.Pool({ connectionString: url });
  await adminPool.query(`create schema ${schema}`);
  await adminPool.end();

  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  try {
    const c = await db.connect();
    try { await migrate(c); } finally { c.release(); }

    const pw = await hashPassword('password123');
    const { rows: [alice] } = await db.query<{ id: string }>(
      `insert into app_user (username, password_hash, roles, api_key) values ('alice', $1, '{admin}', $2) returning id`,
      [pw, hashToken('key-alice')],
    );
    const { rows: [bob] } = await db.query<{ id: string }>(
      `insert into app_user (username, password_hash, roles, api_key) values ('bob', $1, '{request}', $2) returning id`,
      [pw, hashToken('key-bob')],
    );

    const app = await buildApp({ db });

    // 1. Alice creates a non-collaborative shared playlist with 2 seed tracks.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/music/playlists',
      headers: { 'x-api-key': 'key-alice' },
      payload: {
        title: 'Sunday Morning',
        description: 'Chill indie & jazz',
        collaborative: false,
        isShared: true,
        tracks: [
          { title: 'Nude', artistName: 'Radiohead', albumTitle: 'In Rainbows', durationMs: 255000 },
          { title: 'Reckoner', artistName: 'Radiohead', albumTitle: 'In Rainbows', durationMs: 290000 },
        ],
      },
    });
    assert.equal(createRes.statusCode, 201);
    const pl = createRes.json();
    assert.equal(pl.title, 'Sunday Morning');
    assert.equal(pl.tracks.length, 2);
    assert.ok(pl.shareToken);

    // 2. Bob can view it, but cannot add tracks while collaborative is false and he is not an editor.
    const bobList = (await app.inject({ method: 'GET', url: '/api/music/playlists', headers: { 'x-api-key': 'key-bob' } })).json();
    assert.equal(bobList.playlists.length, 1);
    assert.equal(bobList.playlists[0].canEdit, false);

    const bobDenied = await app.inject({
      method: 'POST',
      url: `/api/music/playlists/${pl.id}/tracks`,
      headers: { 'x-api-key': 'key-bob' },
      payload: { title: 'All I Need', artistName: 'Radiohead' },
    });
    assert.equal(bobDenied.statusCode, 403);

    // 3. Alice turns collaborative ON -> Bob can now add & reorder tracks.
    const patchCollab = await app.inject({
      method: 'PATCH',
      url: `/api/music/playlists/${pl.id}`,
      headers: { 'x-api-key': 'key-alice' },
      payload: { collaborative: true },
    });
    assert.equal(patchCollab.statusCode, 200);
    assert.equal(patchCollab.json().collaborative, true);

    const bobAdd = await app.inject({
      method: 'POST',
      url: `/api/music/playlists/${pl.id}/tracks`,
      headers: { 'x-api-key': 'key-bob' },
      payload: { title: 'All I Need', artistName: 'Radiohead', albumTitle: 'In Rainbows' },
    });
    assert.equal(bobAdd.statusCode, 201);
    const afterAdd = bobAdd.json();
    assert.equal(afterAdd.tracks.length, 3);
    assert.equal(afterAdd.tracks[2].addedByName, 'bob');

    // Bob reorders tracks (puts All I Need first).
    const newOrder = [afterAdd.tracks[2].id, afterAdd.tracks[0].id, afterAdd.tracks[1].id];
    const reorderRes = await app.inject({
      method: 'PUT',
      url: `/api/music/playlists/${pl.id}/reorder`,
      headers: { 'x-api-key': 'key-bob' },
      payload: { trackIds: newOrder },
    });
    assert.equal(reorderRes.statusCode, 200);
    assert.equal(reorderRes.json().tracks[0].title, 'All I Need');

    // 4. Explicit collaborator invite works even when collaborative is toggled off.
    await app.inject({
      method: 'PATCH',
      url: `/api/music/playlists/${pl.id}`,
      headers: { 'x-api-key': 'key-alice' },
      payload: { collaborative: false },
    });
    const inviteRes = await app.inject({
      method: 'POST',
      url: `/api/music/playlists/${pl.id}/collaborators`,
      headers: { 'x-api-key': 'key-alice' },
      payload: { userId: bob!.id, role: 'editor' },
    });
    assert.equal(inviteRes.statusCode, 200);
    assert.equal(inviteRes.json().collaborators.length, 1);

    const bobDel = await app.inject({
      method: 'DELETE',
      url: `/api/music/playlists/${pl.id}/tracks/${afterAdd.tracks[1].id}`,
      headers: { 'x-api-key': 'key-bob' },
    });
    assert.equal(bobDel.statusCode, 200);
    assert.equal(bobDel.json().tracks.length, 2);

    // 5. Share link lookup and fork/copy into Bob's own playlists.
    const sharedRes = await app.inject({
      method: 'GET',
      url: `/api/music/playlists/shared/${pl.shareToken}`,
      headers: { 'x-api-key': 'key-bob' },
    });
    assert.equal(sharedRes.statusCode, 200);
    assert.equal(sharedRes.json().id, pl.id);

    const copyRes = await app.inject({
      method: 'POST',
      url: `/api/music/playlists/shared/${pl.shareToken}/copy`,
      headers: { 'x-api-key': 'key-bob' },
      payload: { title: 'Bob Sunday Mix' },
    });
    assert.equal(copyRes.statusCode, 201);
    const copied = copyRes.json();
    assert.equal(copied.title, 'Bob Sunday Mix');
    assert.equal(copied.ownerId, bob!.id);
    assert.equal(copied.tracks.length, 2);

    // 6. Live "Listening now" heartbeat & stop clearing.
    const hbAlice = await app.inject({
      method: 'POST',
      url: '/api/music/listening',
      headers: { 'x-api-key': 'key-alice' },
      payload: { active: true, title: 'Weird Fishes/Arpeggi', artistName: 'Radiohead', albumTitle: 'In Rainbows', progressSec: 42, durationSec: 318, isPlaying: true },
    });
    assert.equal(hbAlice.statusCode, 200);
    const hbBob = await app.inject({
      method: 'POST',
      url: '/api/music/listening',
      headers: { 'x-api-key': 'key-bob' },
      payload: { active: true, title: 'Dreams', artistName: 'Fleetwood Mac', progressSec: 15, durationSec: 257, isPlaying: true },
    });
    assert.equal(hbBob.statusCode, 200);

    const live1 = (await app.inject({ method: 'GET', url: '/api/music/listening', headers: { 'x-api-key': 'key-alice' } })).json();
    assert.equal(live1.listeners.length, 2);
    assert.ok(live1.listeners.some((l: { username: string; title: string }) => l.username === 'alice' && l.title === 'Weird Fishes/Arpeggi'));
    assert.ok(live1.listeners.some((l: { username: string; title: string }) => l.username === 'bob' && l.title === 'Dreams'));

    // Bob stops playback -> immediately cleared from active listeners.
    await app.inject({
      method: 'POST',
      url: '/api/music/listening',
      headers: { 'x-api-key': 'key-bob' },
      payload: { active: false },
    });
    const live2 = (await app.inject({ method: 'GET', url: '/api/music/listening', headers: { 'x-api-key': 'key-alice' } })).json();
    assert.equal(live2.listeners.length, 1);
    assert.equal(live2.listeners[0].userId, alice!.id);

    await app.close();
  } finally {
    await db.query(`drop schema if exists ${schema} cascade`);
    await db.end();
  }
});
