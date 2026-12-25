import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => { if (url) { ({ db, drop } = await testDb('no_playback')); dir = await mkdtemp(join(tmpdir(), 'muse-no-playback-')); } });
after(async () => { if (url) { await drop(); await rm(dir, { recursive: true, force: true }); } });

test('no route sends a film or an episode, and music comes only from the routes that had it', { skip, timeout: 60_000 }, async () => {
  const offline: typeof fetch = () => Promise.reject(new Error('offline')); // no route may leave this machine for this
  const app = buildApp({ db, fetch: offline, probeFetch: offline });
  await db.query(`insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2)`, [await hashPassword('a password'), createHash('sha256').update('key').digest('hex')]);
  const headers = { 'x-api-key': 'key' };
  // Real files, each with bytes of its own to look for. A name the music routes take too, so that it is the kind of
  // title that keeps a film back and not its extension.
  const title = async (kind: string, name: string) => {
    const path = join(dir, name), bytes = `the bytes of ${name}`;
    await writeFile(path, bytes);
    const id = (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, name])).rows[0].id as string;
    // A film has no parts; a show has episodes and an album tracks.
    const units = kind === 'movie' ? [] : (await db.query(`insert into unit (work_id, kind, title) values ($1, $2, $3) returning id`, [id, kind === 'series' ? 'episode' : 'track', name])).rows.map((r) => r.id as string);
    const fileId = (await db.query(`insert into file (work_id, unit_ids, path, size) values ($1, $2, $3, $4) returning id`, [id, units, path, bytes.length])).rows[0].id as string;
    return { bytes, ids: [id, fileId, ...units] };
  };
  const film = await title('movie', 'film.webm'), episode = await title('series', 'episode.webm'), song = await title('album', 'song.webm');

  const spec = (await app.inject({ url: '/api/openapi.json', headers })).json() as { paths: Record<string, Record<string, unknown>> };
  const routes = [...Object.entries(spec.paths).filter(([, ops]) => 'get' in ops).map(([path]) => path), '/rest/stream', '/rest/download'].filter((p) => p !== '/api/events');
  assert.ok(routes.length > 150, 'the sweep sees the whole API');
  const sent = { film: new Set<string>(), song: new Set<string>() };
  const ask = async (path: string) => {
    for (const { bytes, ids } of [film, episode, song]) {
      for (const id of path.includes('{') || path.startsWith('/rest/') ? ids : ids.slice(0, 1)) {
        const query = path.startsWith('/rest/') ? `?id=${id}&apiKey=key&f=json` : '';
        const res = await app.inject({ url: path.replace(/\{[^}]+\}/g, id) + query, headers });
        if (res.rawPayload.includes(bytes)) sent[bytes === song.bytes ? 'song' : 'film'].add(path);
      }
    }
  };
  for (let i = 0; i < routes.length; i += 8) await Promise.all(routes.slice(i, i + 8).map(ask));
  assert.deepEqual([...sent.film], [], 'Muse 360 manages films and shows; a media server plays them');
  // May get shorter, never longer. It also shows that the sweep finds a route that does send a file.
  assert.deepEqual([...sent.song].sort(), ['/api/music/stream/{fileId}', '/rest/download', '/rest/stream']);
  await app.close();
});
