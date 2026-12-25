import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance, RouteOptions } from 'fastify';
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
  // Every route there is, whatever registers it and wherever: Fastify announces the server before it has any.
  const all: RouteOptions[] = [];
  const watch = (m: unknown) => { (m as { fastify: FastifyInstance }).fastify.addHook('onRoute', (r) => { if ([r.method].flat().includes('GET')) all.push(r); }); };
  subscribe('fastify.initialization', watch);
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

  await app.ready();
  unsubscribe('fastify.initialization', watch);
  // Left out: the event stream never ends, the backup copies the whole database, and remote access runs programs.
  const skipped = ['/api/events', '/api/backup', '/api/music/remote/status'];
  // One route answers every /rest operation, so the operations are read from its source.
  const rest = [...(await readFile(new URL('../src/opensubsonic.ts', import.meta.url), 'utf8')).matchAll(/^\s+case '(\w+)':/gm)].map((m) => `/rest/${m[1]}`);
  assert.ok(rest.includes('/rest/stream') && rest.length > 20, 'the sweep sees the /rest operations');
  const routes = all.filter((r) => !skipped.includes(r.url)).flatMap((r) => (r.url === '/rest/:op' ? rest.map((url) => ({ ...r, url })) : [r]));
  assert.ok(routes.length > 150, 'the sweep sees every route');
  // An Alexa address is signed, so the sweep below cannot guess one: make a real one for each file.
  await db.query(`insert into setting (key, value) values ('music.alexa.config', $1)`, [JSON.stringify({ enabled: true, webhookToken: 'hook', streamSecret: 'secret' })]);
  const alexa = (id: string) => signAlexaStreamToken({ k: 't', id, fmt: 'mp3', br: 256, exp: Math.floor(Date.now() / 1000) + 600 }, 'secret');
  // Values each route's own checks accept: the id wherever one could go, in required values and in any optional one named for an id.
  type Rule = { enum?: unknown[]; type?: string; minimum?: number; pattern?: string; minLength?: number; maxLength?: number };
  type Fields = { properties?: Record<string, Rule>; required?: string[] };
  const value = (rule: Rule = {}, id: string) => {
    if (rule.enum) return String(rule.enum[0]);
    if (/integer|number/.test(rule.type ?? '')) return String(rule.minimum ?? 1);
    const fits = (v: string) => v.length >= (rule.minLength ?? 0) && v.length <= (rule.maxLength ?? Infinity) && new RegExp(rule.pattern ?? '').test(v);
    return [id, '1', '2020', 'tt2020', 'tmdb-1', 'music-trending-albums'].find(fits) ?? id;
  };
  const sent = { film: new Set<string>(), song: new Set<string>() };
  const refused = new Set<string>();
  const ask = async ({ url: path, schema }: RouteOptions) => {
    const { properties = {}, required = [] } = (schema?.querystring ?? {}) as Fields;
    const names = Object.keys(properties).filter((q) => required.includes(q) || /id$/i.test(q));
    const params = (schema?.params as Fields | undefined)?.properties;
    for (const { bytes, ids } of [film, episode, song]) {
      for (const id of /[:*]/.test(path) || names.length || path.startsWith('/rest/') ? ids : ids.slice(0, 1)) {
        const query = path.startsWith('/rest/') ? `id=${id}&apiKey=key&f=json` : new URLSearchParams(names.map((q) => [q, value(properties[q], id)])).toString();
        const res = await app.inject({ url: `${path.replace(':signedToken', alexa(id)).replace(/:(\w+)|\*/g, (_, name) => value(params?.[name], id))}?${query}`, headers });
        if (res.rawPayload.includes(bytes)) sent[bytes === song.bytes ? 'song' : 'film'].add(path);
        if (res.statusCode === 400 && /"(?:params|querystring)[ /]/.test(res.body)) refused.add(`${path} ${res.body}`);
      }
    }
  };
  for (let i = 0; i < routes.length; i += 8) await Promise.all(routes.slice(i, i + 8).map(ask));
  assert.deepEqual([...refused], [], 'every route takes the values it is asked with; add one that fits to value()');
  assert.deepEqual([...sent.film], [], 'Muse 360 manages films and shows; a media server plays them');
  // May get shorter, never longer. It also shows that the sweep finds a route that does send a file. Speakers get the
  // fifth address, which only casting makes: music-connect-jam.test.ts checks that one.
  assert.deepEqual([...sent.song].sort(), ['/api/music/alexa/stream/:signedToken', '/api/music/stream/:fileId', '/rest/download', '/rest/stream']);
  await app.close();
});
