// A subscribed list kept as a collection on Plex: made, kept in step, remade when deleted in Plex, deleted on unsubscribe.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { AGGREGATOR_HEADER } from '@muse/cache';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('collections')); });
after(async () => { if (url) await drop(); });

test('lists as Plex collections: admins only; made per library, kept in step, remade, deleted on unsubscribe', { skip }, async () => {
  let items = [{ media_type: 'movie', id: 10, rank: 1 }, { media_type: 'tv', id: 20, rank: 2 }];
  const colls = new Map<string, { section: string; title: string; keys: string[] }>();
  let n = 0;
  const fake = (async (u: string, init?: RequestInit) => {
    const { pathname, searchParams: q } = new URL(u);
    const method = init?.method ?? 'GET';
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { [AGGREGATOR_HEADER]: '1' } });
    const keysOf = (uri: string) => uri.split('/library/metadata/')[1]!.split(',');
    if (pathname === '/v1/lists/trakt-9') return json({ id: 'trakt-9', title: 'Horror picks', items });
    if (pathname === '/library/collections' && method === 'POST') {
      assert.equal(q.get('uri')!.startsWith('server://mid/com.plexapp.plugins.library/library/metadata/'), true);
      const key = `c${++n}`;
      colls.set(key, { section: q.get('sectionId')!, title: q.get('title')!, keys: keysOf(q.get('uri')!) });
      return json({ MediaContainer: { Metadata: [{ ratingKey: key }] } });
    }
    let m = pathname.match(/^\/library\/collections\/(\w+)\/children$/);
    if (m) return colls.has(m[1]!) ? json({ MediaContainer: { Metadata: colls.get(m[1]!)!.keys.map((ratingKey) => ({ ratingKey })) } }) : json({}, 404);
    m = pathname.match(/^\/library\/collections\/(\w+)\/items(?:\/(\w+))?$/);
    if (m && method === 'PUT') { colls.get(m[1]!)!.keys.push(...keysOf(q.get('uri')!)); return json({}); }
    if (m && method === 'DELETE') { const c = colls.get(m[1]!)!; c.keys = c.keys.filter((k) => k !== m![2]); return json({}); }
    m = pathname.match(/^\/library\/metadata\/(\w+)$/);
    if (m && method === 'DELETE') return colls.delete(m[1]!) ? json({}) : json({}, 404);
    if (pathname.startsWith('/hubs/')) return json({});
    return json({ error: `unexpected ${method} ${pathname}` }, 500);
  }) as typeof fetch;
  const app = buildApp({ db, fetch: fake, aggregator: 'http://agg.test', aggregatorToken: 't' });

  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles) values ('boss', $1, '{admin}'), ('kid', $1, '{request}')`, [pw]);
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms","token":"t","machineId":"mid"}') returning id`);
  const title = async (kind: string, type: string, tmdb: number, key: string, section: string) => {
    const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, key]);
    await db.query(`insert into external_id (work_id, provider, namespace, value, status) values ($1, 'tmdb', $2, $3, 'current')`, [w.id, type === 'movie' ? 'movie' : 'tv', String(tmdb)]);
    await db.query(`insert into media_item (server_id, key, section_key, type, title, work_id, match) values ($1, $2, $3, $4, $2, $5, 'matched')`, [srv.id, key, section, type, w.id]);
  };
  await title('movie', 'movie', 10, '101', '1');
  await title('movie', 'movie', 11, '102', '1');
  await title('series', 'show', 20, '201', '2');
  await title('movie', 'movie', 99, '199', '1'); // not on the list

  const login = async (username: string) => String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  const kid = await login('kid');
  const boss = await login('boss');
  const body = { listId: 'trakt-9', mode: 'shelf', options: { plexCollection: true } };
  assert.equal((await app.inject({ method: 'POST', url: '/api/lists/subscriptions', headers: { cookie: kid }, payload: body })).statusCode, 403);
  const sub = (await app.inject({ method: 'POST', url: '/api/lists/subscriptions', headers: { cookie: boss }, payload: body })).json();
  const sync = async () => (await app.inject({ method: 'POST', url: `/api/lists/subscriptions/${sub.id}/sync`, headers: { cookie: boss } })).json();
  const state = () => [...colls.values()].map((c) => `${c.section}:${c.title}:${[...c.keys].sort().join(',')}`).sort();

  assert.equal((await sync()).plex, undefined);
  assert.deepEqual(state(), ['1:Horror picks:101', '2:Horror picks:201'], 'one collection per library with titles from the list');

  items = [{ media_type: 'movie', id: 11, rank: 1 }, { media_type: 'movie', id: 10, rank: 2 }];
  await sync();
  assert.deepEqual(state(), ['1:Horror picks:101,102'], 'a title added; the shows library has nothing left, so its collection goes');

  colls.clear(); // someone deleted it in Plex
  await sync();
  assert.deepEqual(state(), ['1:Horror picks:101,102'], 'made again');

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/lists/subscriptions/${sub.id}`, headers: { cookie: boss } })).statusCode, 204);
  assert.deepEqual(state(), [], 'unsubscribing deletes it');
  assert.equal((await db.query(`select count(*)::int as n from plex_collection`)).rows[0].n, 0);
  await app.close();
});
