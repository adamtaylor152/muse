import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { mail } from '../src/auth.ts';
import { setSetting } from '../src/jobs.ts';
import { skip, testDb, url } from './db.ts';

// plex.tv stub: PIN n is approved with token `tok-n`; each token belongs to one Plex account.
const accounts: Record<string, { id: number; uuid: string; username: string; email?: string; thumb?: string }> = {
  'tok-owner': { id: 10, uuid: 'u10', username: 'owner', email: 'owner@example.com' },
  'tok-3': { id: 20, uuid: 'u20', username: 'carol', email: 'carol@example.com' },
  'tok-4': { id: 21, uuid: 'u21', username: 'admin', email: 'friend@example.com' },
  'tok-5': { id: 22, uuid: 'u22', username: 'davey', email: 'DAVE@example.com', thumb: 'https://plex.tv/users/u22/avatar' },
  'tok-6': { id: 23, uuid: 'u23', username: 'mumplex', email: 'mum@plex.example' },
};
const friends = [{ id: 21, uuid: 'u21', username: 'admin', email: 'friend@example.com' }, { id: 24, uuid: 'u24', username: 'erin' }];
const homeXml = `<MediaContainer><User id="10" uuid="u10" username="owner" email="owner@example.com" restricted="0"/><User id="22" uuid="u22" username="davey" email="DAVE@example.com" restricted="0"/><User id="25" uuid="u25" title="Kids" username="" email="" restricted="1"/></MediaContainer>`;

const plexFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const u = new URL(String(input));
  const token = new Headers(init.headers).get('x-plex-token') ?? '';
  if (u.pathname === '/api/v2/pins') return Response.json({ id: 1, code: 'c' });
  const pin = /^\/api\/v2\/pins\/(\d+)$/.exec(u.pathname)?.[1];
  if (pin) return Response.json({ authToken: `tok-${pin}` });
  if (u.pathname === '/api/v2/user') return accounts[token] ? Response.json(accounts[token]) : new Response('no', { status: 401 });
  if (u.pathname === '/api/v2/friends') return Response.json(token === 'tok-owner' ? friends : []);
  if (u.pathname === '/api/home/users') return new Response(token === 'tok-owner' ? homeXml : '<MediaContainer/>');
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let db: pg.Pool;
let drop: () => Promise<void>;
let app: ReturnType<typeof buildApp>;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('invites'));
  app = buildApp({ db, fetch: plexFetch });
});
after(async () => { if (url) { await app.close(); await drop(); } });

const cookieOf = (res: { headers: Record<string, unknown> }) => ({ cookie: String(res.headers['set-cookie']).split(';')[0]! });
const plexSignIn = (pin: number, invite?: string) => app.inject({ method: 'GET', url: `/api/auth/plex/${pin}${invite ? `?invite=${invite}` : ''}` });
const userByName = async (name: string) => (await db.query(`select username, email, plex_id, roles, avatar from app_user where username = $1`, [name])).rows[0];

test('invites, Plex sign-in rules, linking and importing Plex users', { skip }, async () => {
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'correct horse' } }));
  await setSetting(db, 'plex.token', 'tok-owner');

  // Invite with a password.
  const inv = await app.inject({ method: 'POST', url: '/api/invites', headers: admin, payload: { note: 'Mum', email: 'mum@example.com' } });
  assert.equal(inv.statusCode, 201);
  const { token } = inv.json();
  assert.equal((await app.inject({ method: 'GET', url: `/api/auth/invite/${token}` })).json().email, 'mum@example.com', 'public: no session needed');
  assert.equal((await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { username: 'ADMIN', password: 'mumpassword' } })).statusCode, 409);
  const accepted = await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { username: 'mum', password: 'mumpassword' } });
  assert.equal(accepted.statusCode, 201);
  const mum = cookieOf(accepted);
  const me = (await app.inject({ method: 'GET', url: '/api/me', headers: mum })).json();
  assert.deepEqual([me.username, me.email, me.roles], ['mum', 'mum@example.com', ['request', 'create_issues']]);
  assert.equal((await app.inject({ method: 'POST', url: `/api/auth/invite/${token}`, payload: { username: 'mum2', password: 'mumpassword' } })).statusCode, 410, 'single use');
  assert.equal((await app.inject({ method: 'GET', url: `/api/auth/invite/${token}` })).statusCode, 410);
  assert.equal((await app.inject({ method: 'GET', url: '/api/invites', headers: mum })).statusCode, 403, 'members can’t see invites');
  assert.equal((await app.inject({ method: 'POST', url: '/api/invites', headers: mum, payload: {} })).statusCode, 403);
  const listed = (await app.inject({ method: 'GET', url: '/api/invites', headers: admin })).json();
  assert.equal(listed[0].usedBy, 'mum');
  assert.ok(!('token' in listed[0]) && !('tokenHash' in listed[0]), 'tokens never listed');

  // Plex sign-in: someone the server isn't shared with needs an invite.
  assert.equal((await plexSignIn(3)).statusCode, 403);
  const plexInvite = (await app.inject({ method: 'POST', url: '/api/invites', headers: admin, payload: { roles: ['request'] } })).json().token;
  assert.equal((await plexSignIn(3, plexInvite)).json().done, true);
  assert.deepEqual(await userByName('carol'), { username: 'carol', email: 'carol@example.com', plex_id: '20', roles: ['request'], avatar: null });
  assert.equal((await plexSignIn(3, plexInvite)).json().done, true, 'signing in again just signs in');

  // A shared friend whose Plex username matches a local one gets a new account instead of taking it over.
  assert.equal((await plexSignIn(4)).json().done, true);
  assert.equal((await userByName('admin')).plex_id, null);
  assert.equal((await userByName('admin2')).plex_id, '21');

  // A Plex Home member with the same email as a local account is linked to it.
  await app.inject({ method: 'POST', url: '/api/users', headers: admin, payload: { username: 'dave', email: 'dave@example.com', password: 'davepassword' } });
  const dave = cookieOf(await plexSignIn(5));
  assert.equal((await app.inject({ method: 'GET', url: '/api/me', headers: dave })).json().username, 'dave');
  assert.equal((await userByName('dave')).avatar, 'https://plex.tv/users/u22/avatar');

  // Linking Plex to your own account.
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/logins', headers: mum })).json().plex, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex', headers: mum })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/plex/4', headers: mum })).statusCode, 409, 'already someone else’s');
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/plex/6', headers: mum })).json().username, 'mumplex');
  assert.equal((await userByName('mum')).plex_id, '23');
  assert.equal((await userByName('mum')).email, 'mum@example.com', 'keeps the email they had');
  assert.equal(cookieOf(await plexSignIn(6)).cookie.length > 20, true, 'now signs in with Plex');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/me/plex', headers: mum })).statusCode, 200);
  assert.equal((await userByName('mum')).plex_id, null);

  // Plex-only accounts need a password before unlinking.
  const carol = cookieOf(await plexSignIn(3));
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/me/plex', headers: carol })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/password', headers: carol, payload: { password: 'carolpassword' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/password', headers: carol, payload: { password: 'another-one' } })).statusCode, 401, 'needs the current one now');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/me/plex', headers: carol })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'carol', password: 'carolpassword' } })).statusCode, 200);

  // Import: everyone shared, minus the owner and people already here; managed Home users included.
  assert.equal((await app.inject({ method: 'POST', url: '/api/users/import-plex', headers: mum })).statusCode, 403);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/users/import-plex', headers: admin })).json(), { added: 2, linked: 0 });
  assert.equal((await userByName('erin')).plex_id, '24');
  assert.equal((await userByName('Kids')).plex_id, '25');
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/users/import-plex', headers: admin })).json(), { added: 0, linked: 0 });
});

test('invites can be emailed through the email channel', { skip }, async () => {
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct horse' } }));
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/invites', headers: admin, payload });
  assert.equal((await post({ email: 'gran@example.com', send: true })).statusCode, 400, 'no email channel yet');
  await db.query(`insert into notification_channel (name, kind, config) values ('Mail', 'email', '{"type":"email","host":"smtp.example.com","from":"muse@example.com","to":["admin@example.com"]}')`);
  const sent: { to: string[]; subject: string; text: string; host: string }[] = [];
  const real = mail.send;
  mail.send = async (o) => { sent.push(o as never); };
  try {
    const r = await post({ email: 'gran@example.com', send: true, baseUrl: 'http://muse.local:4000/sub/' });
    assert.equal(r.statusCode, 201);
    assert.equal(r.json().token, undefined, 'the link only goes in the email');
    assert.deepEqual([sent[0]!.to, sent[0]!.host], [['gran@example.com'], 'smtp.example.com']);
    const token = /#\/invite\/([\w-]+)/.exec(sent[0]!.text)![1]!;
    assert.match(sent[0]!.text, /http:\/\/muse\.local:4000\/sub\/#\/invite\//);
    assert.equal((await app.inject({ method: 'GET', url: `/api/auth/invite/${token}` })).json().email, 'gran@example.com');
    mail.send = async () => { throw new Error('mail server said no'); };
    const before = (await db.query(`select count(*)::int as n from invite`)).rows[0].n;
    assert.equal((await post({ email: 'x@example.com', send: true })).statusCode, 502);
    assert.equal((await db.query(`select count(*)::int as n from invite`)).rows[0].n, before, 'a failed email leaves no invite behind');
  } finally {
    mail.send = real;
  }
});
