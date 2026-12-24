import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { savePlexToken, setAccountToken, userPlexToken } from '../src/identity.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('home_profiles')); });
after(async () => { if (url) await drop(); });

// plex.tv stub: the owner's Plex Home has the owner (PIN 1111), Kids (little kid, no PIN) and Teen (teen, PIN 2222).
// Switching hands back that profile's own token; each token belongs to one account.
const HOME = { 10: { pin: '1111', token: 'tok-owner' }, 25: { pin: '', token: 'tok-kids' }, 26: { pin: '2222', token: 'tok-teen' }, 27: { pin: '', token: 'tok-guest' } } as Record<number, { pin: string; token: string }>;
const accounts: Record<string, object> = {
  'tok-owner': { id: 10, uuid: 'u10', username: 'owner', email: 'owner@example.com' },
  'tok-kids': { id: 25, uuid: 'u25', username: '', title: 'Kids' },
  'tok-teen': { id: 26, uuid: 'u26', username: '', title: 'Teen' },
  'tok-guest': { id: 27, uuid: 'u27', username: '', title: 'Guest' },
};
const homeXml = `<MediaContainer size="4">
  <User id="10" uuid="u10" admin="1" restricted="0" protected="1" title="owner" username="owner" email="owner@example.com" thumb="https://plex.tv/users/u10/avatar"/>
  <User id="25" uuid="u25" admin="0" restricted="1" restrictionProfile="little_kid" protected="0" title="Kids" username="" email=""/>
  <User id="26" uuid="u26" admin="0" restricted="1" restrictionProfile="teen" protected="1" title="Teen" username="" email=""/>
  <User id="27" uuid="u27" admin="0" restricted="0" protected="0" title="Guest" username="" email=""/>
</MediaContainer>`;
const switches: string[] = [];
const fake = (async (input: string | URL, init: RequestInit = {}) => {
  const u = new URL(String(input));
  const token = new Headers(init.headers).get('x-plex-token') ?? '';
  if (u.host !== 'plex.tv') return new Response('not found', { status: 404 });
  if (u.pathname === '/api/v2/user') return accounts[token] ? Response.json(accounts[token]) : new Response('no', { status: 401 });
  if (u.pathname === '/api/v2/friends') return Response.json([]);
  if (u.pathname === '/api/home/users') return accounts[token] ? new Response(homeXml) : new Response('no', { status: 401 });
  const sw = /^\/api\/home\/users\/(\d+)\/switch$/.exec(u.pathname);
  if (sw && init.method === 'POST' && accounts[token]) {
    const p = HOME[Number(sw[1])]!;
    switches.push(`${sw[1]} pin=${u.searchParams.get('pin') ?? ''}`);
    if (p.pin && u.searchParams.get('pin') !== p.pin) return new Response('<Response code="1041" status="Invalid PIN"/>', { status: 401 });
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><user id="${sw[1]}" authenticationToken="${p.token}" authToken="${p.token}"/>`);
  }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('Plex Home profiles: switch with the PIN Plex checks, each profile its own person with its own token and Plex’s limits', { skip }, async () => {
  const app = buildApp({ db, fetch: fake });
  const { rows: [owner] } = await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('owner', $1, '{admin}', '10') returning id`, [await hashPassword('a password')]);
  await setAccountToken(db, 'tok-owner');
  await savePlexToken(db, owner.id, 'tok-owner');
  const cookie = (r: { headers: Record<string, unknown> }) => ({ cookie: String(r.headers['set-cookie']).split(';')[0]! });
  const o = cookie(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'a password' } }));

  // Importing people brings Kids in with Plex's little-kid limit as their highest rating.
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/users/import-plex', headers: o })).json(), { added: 3, linked: 0 });
  assert.equal((await db.query(`select rating_cap from app_user where plex_id = '25'`)).rows[0].rating_cap, 'G');
  await db.query(`delete from app_user where plex_id = '26'`); // Teen first appears by switching to them

  const home = (await app.inject({ url: '/api/me/plex-home', headers: o })).json();
  assert.deepEqual(home.map((p: { id: string; name: string; pin: boolean; current: boolean; ratingCap: string | null }) => [p.id, p.name, p.pin, p.current, p.ratingCap]),
    [['10', 'owner', true, true, null], ['25', 'Kids', false, false, 'G'], ['26', 'Teen', true, false, 'PG-13'], ['27', 'Guest', false, false, null]]);

  // Kids has no PIN: the browser becomes Kids, and the owner's session ends.
  const toKids = await app.inject({ method: 'POST', url: '/api/me/plex-home/25', headers: o, payload: {} });
  assert.deepEqual(toKids.json(), { ok: true, username: 'Kids' });
  const k = cookie(toKids);
  const kids = (await app.inject({ url: '/api/me', headers: k })).json();
  assert.deepEqual([kids.username, kids.ratingCap, kids.roles.includes('admin')], ['Kids', 'G', false]);
  assert.equal((await app.inject({ url: '/api/me/plex-home', headers: o })).statusCode, 401, 'the old session is gone');
  assert.equal(await userPlexToken(db, kids.id), 'tok-kids');
  const stored = (await db.query(`select token from identity where user_id = $1 and provider = 'plex'`, [kids.id])).rows[0].token;
  assert.ok(stored.startsWith('v1:') && !stored.includes('tok-kids'), 'the profile token is sealed');

  // Their watchlist is their own.
  assert.equal((await app.inject({ method: 'PUT', url: '/api/watchlist/movie/12', headers: k, payload: { title: 'Finding Nemo', year: 2003 } })).statusCode < 300, true);
  assert.equal((await db.query(`select count(*)::int as n from watchlist_item where user_id = $1`, [kids.id])).rows[0].n, 1);
  assert.equal((await db.query(`select count(*)::int as n from watchlist_item where user_id = $1`, [owner.id])).rows[0].n, 0);

  // Kids is limited, and Guest has no limit and no PIN: that would be an open door, so it stays shut. plex.tv is not asked.
  const toGuest = await app.inject({ method: 'POST', url: '/api/me/plex-home/27', headers: k, payload: {} });
  assert.equal(toGuest.statusCode, 403);
  assert.match(toGuest.json().error, /only switch to a profile that has a PIN/);
  assert.deepEqual(switches, ['25 pin=']);

  // Teen has a PIN: asked for, refused when wrong (plex.tv says so), then a new person with Plex's teen limit.
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex-home/26', headers: k, payload: {} })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex-home/26', headers: k, payload: { pin: '9999' } })).statusCode, 403);
  const toTeen = await app.inject({ method: 'POST', url: '/api/me/plex-home/26', headers: k, payload: { pin: '2222' } });
  assert.equal(toTeen.statusCode, 200);
  const teen = (await app.inject({ url: '/api/me', headers: cookie(toTeen) })).json();
  assert.deepEqual([teen.username, teen.ratingCap], ['Teen', 'PG-13']);
  assert.equal(await userPlexToken(db, teen.id), 'tok-teen');

  // An admin has set Teen a tighter limit in Muse than Plex has. Teen switching to themselves with their own PIN does
  // not bring Plex's looser one back.
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [teen.id]);
  const self = await app.inject({ method: 'POST', url: '/api/me/plex-home/26', headers: cookie(toTeen), payload: { pin: '2222' } });
  assert.equal(self.statusCode, 200);
  assert.equal((await app.inject({ url: '/api/me', headers: cookie(self) })).json().ratingCap, 'PG');
  toTeen.headers['set-cookie'] = self.headers['set-cookie']; // Teen's session from here on

  // Teen to Guest: the same open door. Teen to Kids opens nothing (Plex limits Kids more tightly), so no PIN is needed,
  // unless the Kids account in Muse lets through something Teen's does not (titles with no rating).
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex-home/27', headers: cookie(toTeen), payload: {} })).statusCode, 403);
  await db.query(`update app_user set parental = '{"allowUnrated": true}' where id = $1`, [kids.id]);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex-home/25', headers: cookie(toTeen), payload: {} })).statusCode, 403);
  await db.query(`update app_user set parental = '{}' where id = $1`, [kids.id]);
  // Kids has two profiles of its own in Muse, one looser than Plex allows Kids and one with no limit: the limit that
  // comes with the switch brings both down to it, as it would if an admin had set it.
  await db.query(`insert into app_user (username, roles, parent_id, rating_cap) values ('Kids tablet', '{request}', $1, 'PG'), ('Kids tv', '{request}', $1, null)`, [kids.id]);
  await db.query(`update app_user set rating_cap = 'PG' where id = $1`, [kids.id]); // loosened in Muse since
  const again = await app.inject({ method: 'POST', url: '/api/me/plex-home/25', headers: cookie(toTeen), payload: {} });
  assert.equal(again.statusCode, 200);
  assert.deepEqual((await db.query(`select rating_cap from app_user where id = $1 or parent_id = $1 order by username`, [kids.id])).rows.map((r) => r.rating_cap), ['G', 'G', 'G']);

  // Back to the owner with their PIN: the same admin account as before.
  const back = await app.inject({ method: 'POST', url: '/api/me/plex-home/10', headers: cookie(again), payload: { pin: '1111' } });
  assert.equal((await app.inject({ url: '/api/me', headers: cookie(back) })).json().id, owner.id);
  assert.deepEqual(switches, ['25 pin=', '26 pin=9999', '26 pin=2222', '26 pin=2222', '25 pin=', '25 pin=', '10 pin=1111']);

  // Not in this Home: refused before plex.tv is asked.
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/plex-home/77', headers: cookie(back), payload: {} })).statusCode, 404);
  // Someone without Plex sees no profiles.
  await db.query(`insert into app_user (username, password_hash, roles) values ('solo', $1, '{request}')`, [await hashPassword('a password')]);
  const s = cookie(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'solo', password: 'a password' } }));
  assert.deepEqual((await app.inject({ url: '/api/me/plex-home', headers: s })).json(), []);
});
