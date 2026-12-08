import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { accountToken, refreshPlexTokens, savePlexToken, sealStoredTokens, userPlexToken } from '../src/identity.ts';
import { getSetting, setSetting } from '../src/jobs.ts';
import { seal, unseal } from '../src/secrets.ts';
import '../src/app.ts'; // registers the jsonb reader that opens sealed settings
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('identity')); });
after(async () => { if (url) await drop(); });

test('sealed values come back; old plain values pass through', () => {
  const s = seal('tok');
  assert.match(s, /^v1:/);
  assert.notEqual(seal('tok'), s, 'a fresh IV each time');
  assert.equal(unseal(s), 'tok');
  assert.equal(unseal('plain'), 'plain');
  assert.throws(() => unseal(s.slice(0, -4) + 'AAAA'), 'tampering is caught');
});

test('identity follows plex_id; tokens are sealed, upgraded to Plex JWTs, renewed, and fall back to the legacy token', { skip }, async () => {
  const id = (await db.query(`insert into app_user (username, plex_id) values ('al', '77') returning id`)).rows[0].id;
  assert.equal((await db.query(`select external_id from identity where user_id = $1 and provider = 'plex'`, [id])).rows[0].external_id, '77');
  await assert.rejects(db.query(`insert into app_user (username, plex_id) values ('bo', '77')`), 'one Plex account, one person');

  await setSetting(db, 'plex.token', 'owner-plain');
  await sealStoredTokens(db);
  assert.match(await getSetting<string>(db, 'plex.token') ?? '', /^v1:/);
  assert.equal(await accountToken(db), 'owner-plain');

  await savePlexToken(db, id, 'legacy-tok', { uuid: 'u-77', username: 'al' });
  assert.equal(await userPlexToken(db, id), 'legacy-tok');

  // plex.tv: takes the key, then hands out JWTs for device JWTs signed with it.
  let jwk: Record<string, string> | undefined;
  let mode: 'ok' | 'down' | 'nojwk' = 'ok';
  const calls: string[] = [];
  let n = 0;
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    calls.push(u.pathname);
    if (mode === 'down' && u.pathname !== '/api/v2/ping') return new Response('gone', { status: 498 });
    if (u.pathname === '/api/v2/auth/jwk') {
      if (mode === 'nojwk') return new Response('no', { status: 422 });
      assert.equal(new Headers(init?.headers).get('x-plex-token'), 'legacy-tok');
      jwk = JSON.parse(String(init?.body)).jwk;
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/api/v2/auth/nonce') return Response.json({ nonce: 'n1' });
    if (u.pathname === '/api/v2/auth/token') {
      const [h, b, sig] = JSON.parse(String(init?.body)).jwt.split('.');
      const ok = verify(null, Buffer.from(`${h}.${b}`), createPublicKey({ key: { kty: jwk!.kty, crv: jwk!.crv, x: jwk!.x }, format: 'jwk' }), Buffer.from(sig, 'base64url'));
      const claims = JSON.parse(Buffer.from(b, 'base64url').toString());
      assert.ok(ok && claims.nonce === 'n1' && claims.aud === 'plex.tv' && JSON.parse(Buffer.from(h, 'base64url').toString()).kid === jwk!.kid);
      return Response.json({ auth_token: `jwt-${++n}` });
    }
    if (u.pathname === '/api/v2/ping') return Response.json({ pong: true });
    return new Response('?', { status: 404 });
  }) as typeof fetch;

  const row = async () => (await db.query(`select token_kind, jwt_failed, legacy_token is not null as fallback from identity where user_id = $1`, [id])).rows[0];
  await refreshPlexTokens(db, f);
  assert.deepEqual(await row(), { token_kind: 'jwt', jwt_failed: false, fallback: true });
  assert.equal(await userPlexToken(db, id), 'jwt-1');

  await refreshPlexTokens(db, f);
  assert.equal(await userPlexToken(db, id), 'jwt-1', 'not renewed while it has days left');
  await db.query(`update identity set expires_at = now() + interval '1 day'`);
  await refreshPlexTokens(db, f);
  assert.equal(await userPlexToken(db, id), 'jwt-2');

  mode = 'down';
  await db.query(`update identity set expires_at = now()`);
  await refreshPlexTokens(db, f);
  assert.deepEqual(await row(), { token_kind: 'legacy', jwt_failed: true, fallback: false });
  assert.equal(await userPlexToken(db, id), 'legacy-tok');

  // Legacy from now on: pinged at most daily.
  calls.length = 0;
  mode = 'ok';
  await db.query(`update identity set checked_at = now() - interval '2 days'`);
  await refreshPlexTokens(db, f);
  await refreshPlexTokens(db, f);
  assert.deepEqual(calls, ['/api/v2/ping']);

  // A new sign-in starts over; if plex.tv won't take a key, it stays legacy and is pinged.
  mode = 'nojwk';
  await savePlexToken(db, id, 'legacy-tok');
  calls.length = 0;
  await refreshPlexTokens(db, f);
  assert.deepEqual(calls, ['/api/v2/auth/jwk', '/api/v2/ping']);
  assert.deepEqual(await row(), { token_kind: 'legacy', jwt_failed: true, fallback: false });
});

test('keys in integration settings are sealed at rest and read back plain', { skip }, async () => {
  const id = (await db.query(`insert into indexer (name, implementation, settings) values ('Old', 'torznab', '{"url":"http://i","apiKey":"idx-key"}') returning id`)).rows[0].id;
  await db.query(`insert into notification_channel (name, kind, config) values ('Mail', 'email', '{"type":"email","smtp":{"host":"h","password":"pw"}}')`);
  await sealStoredTokens(db);
  const raw = (await db.query(`select settings::text as s from indexer where id = $1`, [id])).rows[0].s;
  assert.doesNotMatch(raw, /idx-key/);
  assert.match(raw, /"url": "http:\/\/i"/, 'only secret fields change');
  assert.deepEqual((await db.query(`select settings from indexer where id = $1`, [id])).rows[0].settings, { url: 'http://i', apiKey: 'idx-key' });
  assert.doesNotMatch((await db.query(`select config::text as c from notification_channel`)).rows[0].c, /"pw"/, 'nested passwords too');
  assert.equal((await db.query(`select config from notification_channel`)).rows[0].config.smtp.password, 'pw');
});
