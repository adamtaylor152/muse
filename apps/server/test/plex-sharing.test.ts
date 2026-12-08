import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { setAccountToken } from '../src/identity.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('plex_sharing')); });
after(async () => { if (url) await drop(); });

// plex.tv's sharing API for one server, M1, with three libraries (plex.tv IDs 101-103 for section keys 1-3).
const LIBS = [{ id: '101', key: '1', title: 'Movies', type: 'movie' }, { id: '102', key: '2', title: 'TV Shows', type: 'show' }, { id: '103', key: '3', title: 'Kids', type: 'movie' }];
type Share = { id: string; userID: number; email: string; username: string; acceptedAt: number; ids: string[] };
let shares: Share[] = [];
let next = 1;
let down = false;
const calls: string[] = [];
const plexTv = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  const method = init?.method ?? 'GET';
  if (u.host !== 'plex.tv') return new Response('not found', { status: 404 });
  if (new Headers(init?.headers).get('x-plex-token') !== 'owner-token') return new Response('unauthorized', { status: 401 });
  if (down) return new Response('unavailable', { status: 503 });
  calls.push(`${method} ${u.pathname}`);
  const xml = (body: string) => new Response(`<?xml version="1.0" encoding="UTF-8"?><MediaContainer>${body}</MediaContainer>`, { headers: { 'content-type': 'application/xml' } });
  if (u.pathname === '/api/servers/M1' && method === 'GET') return xml(`<Server name="Home" machineIdentifier="M1">${LIBS.map((l) => `<Section id="${l.id}" key="${l.key}" type="${l.type}" title="${l.title}"/>`).join('')}</Server>`);
  if (u.pathname === '/api/servers/M1/shared_servers') {
    if (method === 'GET') return xml(shares.map((s) => `<SharedServer id="${s.id}" username="${s.username}" email="${s.email}" userID="${s.userID}" acceptedAt="${s.acceptedAt}">${
      LIBS.map((l) => `<Section id="${l.id}" key="${l.key}" title="${l.title}" type="${l.type}" shared="${s.ids.includes(l.id) ? 1 : 0}"/>`).join('')}</SharedServer>`).join(''));
    const b = JSON.parse(String(init!.body));
    assert.equal(b.server_id, 'M1');
    const to = b.shared_server.invited_id ? { userID: b.shared_server.invited_id, email: `${b.shared_server.invited_id}@plex.test`, username: `plex${b.shared_server.invited_id}`, acceptedAt: 1700000000 }
      : { userID: 0, email: b.shared_server.invited_email, username: '', acceptedAt: 0 }; // by email: an invite until they accept
    shares.push({ id: String(next++), ...to, ids: b.shared_server.library_section_ids.map(String) });
    return xml('');
  }
  const m = /^\/api\/servers\/M1\/shared_servers\/(\d+)$/.exec(u.pathname);
  if (m && method === 'PUT') { shares.find((s) => s.id === m[1])!.ids = JSON.parse(String(init!.body)).shared_server.library_section_ids.map(String); return xml(''); }
  if (m && method === 'DELETE') { shares = shares.filter((s) => s.id !== m[1]); return xml(''); }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('Plex sharing: invite with libraries, change them per person, take them away with the account', { skip }, async () => {
  const app = buildApp({ db, fetch: plexTv });
  await db.query(`insert into app_user (username, password_hash, roles) values ('owner', $1, '{admin}')`, [await hashPassword('owner password')]);
  const { rows: [sam] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('sam', $1, '{request}', '501') returning id`, [await hashPassword('sam password')]);
  const { rows: [kim] } = await db.query(`insert into app_user (username, roles, email) values ('kim', '{request}', 'kim@example.test') returning id`);
  const { rows: [lee] } = await db.query(`insert into app_user (username, roles) values ('lee', '{request}') returning id`);
  const login = async (username: string, password: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } })).headers['set-cookie']).split(';')[0]! });
  const o = await login('owner', 'owner password');
  const s = await login('sam', 'sam password');
  const sharing = async () => (await app.inject({ url: '/api/plex/sharing', headers: o })).json();
  const libs = (userId: string, libraries: string[], headers = o) => app.inject({ method: 'PUT', url: `/api/users/${userId}/plex-libraries`, headers, payload: { libraries } });

  assert.deepEqual(await sharing(), { available: false }, 'no Plex server connected yet');
  assert.equal((await libs(sam.id, ['1'])).statusCode, 400);
  await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://plex:32400","token":"t","machineId":"M1"}')`);
  await setAccountToken(db, 'owner-token');
  shares = [{ id: '9', userID: 777, email: 'old@plex.test', username: 'oldfriend', acceptedAt: 1600000000, ids: ['101'] }]; // shared on plex.tv before MUSE

  // What's there: the libraries, and a friend MUSE has no account for.
  const first = await sharing();
  assert.deepEqual(first.libraries, [{ key: '1', title: 'Movies', type: 'movie' }, { key: '2', title: 'TV Shows', type: 'show' }, { key: '3', title: 'Kids', type: 'movie' }]);
  assert.deepEqual(first.shares, [{ userId: null, plexId: '777', username: 'oldfriend', email: 'old@plex.test', pending: false, libraries: ['1'] }]);

  // Per person: a linked Plex account is shared with directly; someone with only an email gets plex.tv's invite.
  assert.equal((await libs(sam.id, ['1', '2'])).statusCode, 200);
  assert.equal((await libs(kim.id, ['3'])).statusCode, 200);
  assert.equal((await libs(lee.id, ['1'])).statusCode, 400, 'no Plex account and no email');
  assert.equal((await libs(sam.id, ['9'])).statusCode, 400, 'a library the server doesn’t have');
  assert.equal((await libs(sam.id, ['1'], s)).statusCode, 403, 'only an admin');
  let now = (await sharing()).shares;
  assert.deepEqual(now.find((x: { userId: string }) => x.userId === sam.id), { userId: sam.id, plexId: '501', username: 'plex501', email: '501@plex.test', pending: false, libraries: ['1', '2'] });
  assert.deepEqual(now.find((x: { userId: string }) => x.userId === kim.id), { userId: kim.id, plexId: null, username: 'kim@example.test', email: 'kim@example.test', pending: true, libraries: ['3'] });

  // Changing libraries updates the share; none at all stops sharing.
  await libs(sam.id, ['2']);
  assert.deepEqual(shares.find((x) => x.userID === 501)!.ids, ['102']);
  await libs(kim.id, []);
  assert.ok(!shares.some((x) => x.email === 'kim@example.test'));

  // An invite can bring Plex access with it (by email); a Plex failure leaves no invite behind.
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: o, payload: { email: 'new@example.test', plexLibraries: ['1', '3'] } });
  assert.equal(inv.statusCode, 201);
  assert.deepEqual(shares.find((x) => x.email === 'new@example.test')!.ids, ['101', '103']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/invites', headers: o, payload: { plexLibraries: ['1'] } })).statusCode, 400, 'Plex needs an email');
  down = true;
  assert.equal((await app.inject({ method: 'POST', url: '/api/invites', headers: o, payload: { email: 'x@example.test', plexLibraries: ['1'] } })).statusCode, 502);
  assert.equal((await db.query(`select count(*)::int as n from invite`)).rows[0].n, 1, 'the failed invite was taken back');

  // Removing someone can take their Plex access too; if Plex says no, the account stays.
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/users/${sam.id}?plex=unshare`, headers: o })).statusCode, 502);
  assert.equal((await db.query(`select count(*)::int as n from app_user where id = $1`, [sam.id])).rows[0].n, 1);
  down = false;
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/users/${sam.id}?plex=unshare`, headers: o })).statusCode, 204);
  assert.ok(!shares.some((x) => x.userID === 501), 'off the Plex server');
  assert.ok(shares.some((x) => x.userID === 777), 'others untouched');
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/users/${lee.id}`, headers: o })).statusCode, 204, 'without ?plex=unshare Plex isn’t asked');
  assert.ok(!calls.some((c) => /sharings|friends/.test(c)), 'friendships are never touched');
  await app.close();
});
