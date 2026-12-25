import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { signAlexaStreamToken } from '../src/music-alexa.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let dir: string;
before(async () => { if (url) { ({ db, drop } = await testDb('no_playback')); dir = await mkdtemp(join(tmpdir(), 'muse-no-playback-')); } });
after(async () => { if (url) { await drop(); await rm(dir, { recursive: true, force: true }); } });

test('no route sends a film or an episode, and music comes only from the routes that had it', { skip, timeout: 60_000 }, async () => {
  const offline: typeof fetch = () => Promise.reject(new Error('offline')); // no route may leave this machine for this
  const app = buildApp({ db, fetch: offline, probeFetch: offline, images: dir, dockerTransport: { getJson: offline as never, getBuffer: async () => null } });
  await db.query(`insert into app_user (username, password_hash, roles, api_key) values ('admin', $1, '{admin}', $2)`, [await hashPassword('a password'), createHash('sha256').update('key').digest('hex')]);
  const headers = { 'x-api-key': 'key' };
  // Real files, each with bytes of its own to look for. A name every music route takes without converting it, so that it is the kind of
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
  const film = await title('movie', 'film.mp3'), episode = await title('series', 'episode.mp3'), song = await title('album', 'song.mp3');

  const spec = (await app.inject({ url: '/api/openapi.json', headers })).json() as { paths: Record<string, Record<string, unknown>> };
  // Left out: the event stream never ends, the backup copies the whole database, and remote access runs programs.
  const skipped = ['/api/events', '/api/backup', '/api/music/remote/status'];
  // One route answers every /rest operation, so the operations are read from its source.
  const rest = [...(await readFile(new URL('../src/opensubsonic.ts', import.meta.url), 'utf8')).matchAll(/^\s+case '(\w+)':/gm)].map((m) => `/rest/${m[1]}`);
  assert.ok(rest.includes('/rest/stream') && rest.length > 20, 'the sweep sees the /rest operations');
  const routes = [...Object.entries(spec.paths).filter(([, ops]) => 'get' in ops).map(([path]) => path), ...rest].filter((p) => !skipped.includes(p));
  assert.ok(routes.length > 150, 'the sweep sees the whole API');
  // An Alexa address is signed, so the sweep below cannot guess one: make a real one for each file.
  await db.query(`insert into setting (key, value) values ('music.alexa.config', $1)`, [JSON.stringify({ enabled: true, webhookToken: 'hook', streamSecret: 'secret' })]);
  const alexa = (id: string) => signAlexaStreamToken({ k: 't', id, fmt: 'mp3', br: 256, exp: Math.floor(Date.now() / 1000) + 600 }, 'secret');
  // Required values, so that the route gets past its checks, and any optional id, which may name a file.
  const asked = (path: string) => ((spec.paths[path]?.get as { parameters?: { name: string; in: string; required: boolean }[] } | undefined)?.parameters ?? [])
    .filter((q) => q.in === 'query' && (q.required || /id$/i.test(q.name))).map((q) => q.name);
  const sent = { film: new Set<string>(), song: new Set<string>() };
  const ask = async (path: string) => {
    for (const { bytes, ids } of [film, episode, song]) {
      for (const id of path.includes('{') || asked(path).length || path.startsWith('/rest/') ? ids : ids.slice(0, 1)) {
        const query = path.startsWith('/rest/') ? `?id=${id}&apiKey=key&f=json` : `?${asked(path).map((q) => `${q}=${id}`).join('&')}`;
        const res = await app.inject({ url: path.replace('{signedToken}', alexa(id)).replace(/\{[^}]+\}/g, id) + query, headers });
        if (res.rawPayload.includes(bytes)) sent[bytes === song.bytes ? 'song' : 'film'].add(path);
      }
    }
  };
  for (let i = 0; i < routes.length; i += 8) await Promise.all(routes.slice(i, i + 8).map(ask));
  assert.deepEqual([...sent.film], [], 'Muse 360 manages films and shows; a media server plays them');
  // May get shorter, never longer. It also shows that the sweep finds a route that does send a file. Speakers get the
  // fifth address, which only casting makes: music-connect-jam.test.ts checks that one.
  assert.deepEqual([...sent.song].sort(), ['/api/music/alexa/stream/{signedToken}', '/api/music/stream/{fileId}', '/rest/download', '/rest/stream']);
  await app.close();
});
