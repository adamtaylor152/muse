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

let nextPin = 1;
const plexFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const u = new URL(String(input));
  const token = new Headers(init.headers).get('x-plex-token') ?? '';
  if (u.host === 'jf.test' && u.pathname === '/Users') return Response.json([{ Id: 'jf-1', Name: 'Erin' }, { Id: 'jf-2', Name: 'gramps', Policy: { IsAdministrator: true } }, { Id: 'jf-3', Name: 'Kiddo', Policy: { EnableAllFolders: false, EnabledFolders: ['kids'], BlockedTags: ['Scary '], AllowedTags: [], BlockUnratedItems: ['Movie'] } }]);
  if (u.pathname === '/api/v2/pins') return Response.json({ id: nextPin, code: 'c' });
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

const cookieOf = (res: { headers: Record<string, unknown> }) => {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw.map(String) : raw ? [String(raw)] : [];
  const sess = list.find((c) => c.startsWith('muse_session=')) ?? list[0] ?? '';
  return { cookie: sess.split(';')[0]! };
};
const plexSignIn = async (pin: number, invite?: string) => {
  nextPin = pin;
  const started = await app.inject({ method: 'POST', url: '/api/auth/plex' });
  const pinCookie = String(started.headers['set-cookie'] ?? '').split(';')[0]!;
  return app.inject({
    method: 'POST',
    url: `/api/auth/plex/${pin}${invite ? `?invite=${invite}` : ''}`,
    headers: { cookie: pinCookie },
  });
};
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
  nextPin = 4;
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex', headers: mum })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex/4', headers: mum })).statusCode, 409, 'already someone else’s');
  nextPin = 6;
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex', headers: mum })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex/6', headers: mum })).json().username, 'mumplex');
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

test('people page: link accounts by hand, set a picture, add everyone from Jellyfin or Emby', { skip }, async () => {
  const admin = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'correct horse' } }));
  const list = async () => (await app.inject({ method: 'GET', url: '/api/users', headers: admin })).json() as { id: string; username: string; plexId: string | null; jellyfinId: string | null; avatar: string | null; roles: string[] }[];
  const patch = (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: admin, payload });

  await db.query(`insert into media_server (kind, name, settings) values ('emby', 'Emby', '{"url":"http://jf.test","apiKey":"k"}')`);
  const accounts = (await app.inject({ method: 'GET', url: '/api/users/accounts', headers: admin })).json();
  assert.equal(accounts.jellyfinKind, 'emby');
  assert.deepEqual(accounts.jellyfin.map((a: { name: string }) => a.name), ['Erin', 'gramps', 'Kiddo']);
  assert.ok(accounts.plex.some((a: { name: string }) => a.name === 'owner'), 'the owner can be linked too');

  // "erin" exists from the Plex import (no Jellyfin link yet). A name is not proof of who someone is (an invited
  // person could have picked it), so she is left alone for an admin to link. gramps is new, and gets no admin from Emby.
  const imp = await app.inject({ method: 'POST', url: '/api/users/import-jellyfin', headers: admin });
  assert.deepEqual(imp.json(), { added: 2, linked: 0, kind: 'emby', notLinked: ['Erin'], limited: ['Kiddo'], limitsCarried: ['Kiddo'] });
  // Emby's blocked tags come with a new person, in the lower case Muse compares tags in.
  assert.deepEqual((await db.query(`select parental from app_user where username = 'Kiddo'`)).rows[0].parental, { blockedTags: ['scary'] });
  let people = await list();
  const erin = people.find((p) => p.username === 'erin')!;
  assert.equal(erin.jellyfinId, null);
  assert.equal((await patch(erin.id, { jellyfinId: 'jf-1' })).statusCode, 200, 'an admin links her by hand');
  // Emby limited Kiddo to some libraries: Muse's are not Emby's, so Kiddo starts with none, not all.
  assert.deepEqual((await db.query(`select library_access as access, (select count(*)::int from user_library l where l.user_id = u.id) as n from app_user u where username = 'Kiddo'`)).rows[0], { access: 'selected', n: 0 });
  assert.equal((await db.query(`select library_access from app_user where username = 'gramps'`)).rows[0].library_access, 'all');
  assert.deepEqual(people.find((p) => p.username === 'gramps')!.roles, ['request', 'create_issues']);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/users/import-jellyfin', headers: admin })).json(), { added: 0, linked: 0, kind: 'emby', notLinked: [], limited: [], limitsCarried: [] });

  // By hand: an account linked elsewhere is refused; unlinking and a picture work.
  const gramps = people.find((p) => p.username === 'gramps')!;
  assert.equal((await patch(gramps.id, { jellyfinId: 'jf-1' })).statusCode, 409);
  assert.equal((await patch(gramps.id, { plexId: '99', avatar: 'data:image/jpeg;base64,AAAA' })).statusCode, 200);
  assert.equal((await patch(gramps.id, { avatar: 'javascript:alert(1)' })).statusCode, 400);
  people = await list();
  assert.deepEqual([people.find((p) => p.id === gramps.id)!.plexId, people.find((p) => p.id === gramps.id)!.avatar], ['99', 'data:image/jpeg;base64,AAAA']);
  assert.equal((await patch(gramps.id, { jellyfinId: null, avatar: null })).statusCode, 200);
  assert.equal((await list()).find((p) => p.id === gramps.id)!.jellyfinId, null);

  // Members can't link accounts.
  const member = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'mum', password: 'mumpassword' } }));
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/users/${gramps.id}`, headers: member, payload: { plexId: '1' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: '/api/users/accounts', headers: member })).statusCode, 403);
});
