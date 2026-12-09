import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('stop_stream')); });
after(async () => { if (url) await drop(); });

// Plex and Jellyfin servers with active streams; terminate ends them (or is refused, as on a Plex server without Plex Pass).
let playing = true;
let jfPlaying = true;
let refuse = false;
const ended: string[] = [];
const fake = (async (input: string | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  if (u.host === 'jf') {
    if (u.pathname === '/Sessions') {
      return Response.json(jfPlaying ? [{ Id: 'jf-7', UserId: 'u1', UserName: 'kid', PlayState: { IsPaused: false, PlayMethod: 'DirectPlay' }, NowPlayingItem: { Id: 'm1', Type: 'Movie', Name: 'Dune' } }] : []);
    }
    if (u.pathname === '/Sessions/jf-7/Message') {
      ended.push(`jf-msg:${JSON.parse(String(init?.body)).Text}`);
      return new Response(null, { status: 204 });
    }
    if (u.pathname === '/Sessions/jf-7/Playing/Stop') {
      jfPlaying = false;
      ended.push('jf-stop:jf-7');
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  }
  assert.equal(new Headers(init?.headers).get('x-plex-token'), 'owner');
  if (u.pathname === '/status/sessions') {
    return Response.json({ MediaContainer: { size: playing ? 1 : 0, Metadata: playing ? [{ sessionKey: '7', ratingKey: '10', type: 'movie', title: 'Dune', Session: { id: 'abc' }, Player: { state: 'playing' }, User: { id: '501', title: 'kid' } }] : [] } });
  }
  if (u.pathname === '/status/sessions/terminate') {
    if (refuse) return new Response('no', { status: 403 });
    ended.push(`${u.searchParams.get('sessionId')} ${u.searchParams.get('reason')}`);
    playing = false;
    return new Response(null, { status: 200 });
  }
  return new Response('not found', { status: 404 });
}) as unknown as typeof fetch;

test('an admin stops a Plex or Jellyfin stream with a message; members can’t; a stream that ended or a refusal says so', { skip }, async () => {
  const app = buildApp({ db, fetch: fake });
  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles) values ('boss', $1, '{admin}'), ('kid', $1, '{request}')`, [pw]);
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms:32400","token":"owner"}') returning id`);
  const { rows: [jf] } = await db.query(`insert into media_server (kind, name, settings) values ('jellyfin', 'Den', '{"url":"http://jf","apiKey":"k"}') returning id`);
  const login = async (username: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const boss = await login('boss');
  const stop = (serverId: string, payload: object, headers = boss) => app.inject({ method: 'POST', url: `/api/now-playing/${serverId}/stop`, headers, payload });

  assert.equal((await stop(srv.id, { session: '7:10:1700000000000' }, await login('kid'))).statusCode, 403);
  refuse = true;
  const no = await stop(srv.id, { session: '7:10:1700000000000' });
  assert.deepEqual([no.statusCode, no.json().error], [502, 'Plex said no: stopping streams needs Plex Pass on the server.']);
  refuse = false;
  assert.deepEqual((await stop(srv.id, { session: '7:10:1700000000000', reason: 'Bedtime!' })).json(), { stopped: true });
  assert.deepEqual(ended, ['abc Bedtime!']);
  assert.equal((await stop(srv.id, { session: '7:10:1700000000000' })).statusCode, 404, 'already ended');
  playing = true;
  await stop(srv.id, { session: '7:10:1700000000000', reason: '  ' });
  assert.equal(ended[1], 'abc This stream was stopped by the server owner.', 'a blank message gets the default');
  assert.deepEqual((await stop(jf.id, { session: 'jf-7:m1:1', reason: 'Dinner time!' })).json(), { stopped: true });
  assert.ok(ended.includes('jf-msg:Dinner time!') && ended.includes('jf-stop:jf-7'), 'Jellyfin message + stop sent');
  assert.equal((await stop(jf.id, { session: 'jf-7:m1:1' })).statusCode, 404, 'ended Jellyfin stream returns 404');
  await app.close();
});
