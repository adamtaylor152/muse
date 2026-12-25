// Playback rules per person: play, away from home, converting, downloads;
// invitations that carry libraries and rules; the `delete` role.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { policyOf } from '../src/playback-policy.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let app: FastifyInstance;
let dir: string;
let pw: string;
let fileId: string;
let workId: string;
before(async () => {
  if (!url) return;
  ({ db, drop } = await testDb('playback_policy'));
  app = buildApp({ db });
  pw = await hashPassword('a password');
  dir = await mkdtemp(join(tmpdir(), 'muse-policy-'));
  await writeFile(join(dir, 'Song.mp3'), Buffer.alloc(1000));
  workId = (await db.query(`insert into work (kind, title, added_at) values ('album', 'Field recordings', now()) returning id`)).rows[0].id;
  fileId = (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, $2, 10000000, 10000) returning id`, [workId, join(dir, 'Song.mp3')])).rows[0].id;
});
after(async () => { if (url) { await app.close(); await drop(); await rm(dir, { recursive: true, force: true }); } });

type Headers = Record<string, string>;
const AWAY = '203.0.113.9';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'HEAD', u: string, headers: Headers, payload?: object, remoteAddress?: string) =>
  app.inject({ method, url: u, headers, ...(payload ? { payload } : {}), ...(remoteAddress ? { remoteAddress } : {}) } as InjectOptions);
const cookieOf = (res: { headers: Record<string, unknown> }): Headers => ({ cookie: [res.headers['set-cookie']].flat().map(String).find((c) => c.startsWith('muse_session='))!.split(';')[0]! });
const login = async (who: string) => cookieOf(await call('POST', '/api/auth/login', {}, { username: who, password: 'a password' }));
const person = async (name: string, roles = '{request}') =>
  (await db.query<{ id: string }>(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0]!.id;

test('the rules, merged: a managed profile gets the stricter of its own and its account’s; admins have none', () => {
  const open = { play: true, remote: true, transcode: true, download: true, schedules: [] };
  assert.deepEqual(policyOf(undefined), open);
  assert.deepEqual(policyOf({ roles: ['request'] }), open, 'nothing stored: everything allowed, as before');
  assert.deepEqual(policyOf({ roles: ['admin'], playback: { play: false } }), open);
  assert.deepEqual(policyOf({ roles: [], playback: { remote: false }, accountPlayback: { download: false } }),
    { play: true, remote: false, transcode: true, download: false, schedules: [] });

});

test('each rule is enforced on every play route, with a reason the viewer can read', { skip }, async () => {
  const annId = await person('ann');
  await person('root', '{admin}');
  const ann = await login('ann');
  const root = await login('root');
  const set = (id: string, playback: object) => call('PATCH', `/api/users/${id}`, root, { playback });
  const playRoutes = (h: Headers, from?: string) => Promise.all([
    call('GET', `/api/music/stream/${fileId}`, h, undefined, from),
    call('HEAD', `/api/music/stream/${fileId}`, h, undefined, from),
  ]).then((rs) => rs.map((r) => r.statusCode));

  // Nothing set: as before.
  assert.deepEqual(await playRoutes(ann), [200, 200]);
  assert.deepEqual(await playRoutes(ann, AWAY), [200, 200]);
  const me = (await call('GET', '/api/me', ann)).json();
  assert.deepEqual(me.playback, { play: true, remote: true, transcode: true, download: true, schedules: [] });

  // Only an admin sets them, and only with known keys and sane values.
  assert.equal((await call('PATCH', `/api/users/${annId}`, ann, { playback: { play: true } })).statusCode, 403);
  for (const bad of [{ maxStreams: 1 }, { Play: false }, { play: 'no' }, { remote: 0 }]) {
    assert.equal((await set(annId, bad)).statusCode, 400, `${JSON.stringify(bad)} is refused, not dropped or converted`);
  }
  assert.equal((await call('POST', '/api/users', root, { username: 'typo', playback: { remot: false } })).statusCode, 400);
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, {});

  // Playback off: every play route.
  assert.equal((await set(annId, { play: false })).statusCode, 200);
  assert.deepEqual(await playRoutes(ann), [403, 403]);
  const off = await call('GET', `/api/music/stream/${fileId}`, ann);
  assert.deepEqual([off.json().code, /turned off for your account/.test(off.json().error)], ['playback-policy', true]);
  assert.equal((await call('GET', '/api/library', ann)).statusCode, 200, 'browsing is not playback');
  // Speakers and other hardware players, OpenSubsonic apps, and no way around through a Plex Home profile.
  const command = async (action: string) => (await call('POST', '/api/music/players/no-such-speaker/command', ann, { action })).statusCode;
  const jam = await call('POST', '/api/music/jam', ann, { queue: [] });
  assert.equal(jam.statusCode < 300, true, jam.body);
  const jamDo = async (action: string) => (await call('POST', `/api/music/jam/${jam.json().code}/control`, ann, { action })).statusCode;
  assert.deepEqual([await jamDo('play'), await jamDo('next'), await jamDo('prev'), await jamDo('seek'), await jamDo('pause')], [403, 403, 403, 403, 200], 'nor through a Jam');
  for (const op of ['jump', 'remove']) assert.equal((await call('POST', `/api/music/jam/${jam.json().code}/queue`, ann, { op, index: 0 })).statusCode, 403, `a Jam's ${op}`);
  for (const u of ['/api/music/radio/relay?url=http://radio.invalid/live.mp3', '/api/v1/music/radio/relay?url=http://radio.invalid/live.mp3', '/api/music/radio/proxy/00000000-0000-4000-8000-000000000000']) {
    const r = await call('GET', u, ann);
    assert.deepEqual([r.statusCode, r.json().code], [403, 'playback-policy'], u);
  }
  const preset = await call('POST', '/api/smart-home/presets/none/run', ann, {});
  assert.deepEqual([preset.statusCode, preset.json().code], [403, 'playback-policy'], 'nor by a room preset');
  assert.deepEqual([await command('play'), await command('resume'), await command('stop'), await command('pause')], [403, 403, 404, 404], 'stopping and pausing are never refused by the rules');
  assert.equal((await call('POST', '/api/me/plex-home/1', ann)).statusCode, 403);
  await db.query(
    `insert into mobile_device (user_id, client_device_id, device_name, platform, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at)
     values ($1, 'tv-1', 'TV', 'ios', encode(sha256('app-token'), 'hex'), encode(sha256('app-refresh'), 'hex'), now() + interval '1 hour', now() + interval '30 days')`, [annId]);
  const key = (await call('POST', '/api/me/api-key', ann)).json().apiKey as string;
  assert.deepEqual(await playRoutes({ authorization: 'Bearer app-token' }), [403, 403]);
  assert.deepEqual(await playRoutes({ 'x-api-key': key }), [403, 403]);
  for (const op of ['stream', 'download']) {
    const sub = (await call('GET', `/rest/${op}.view?f=json&apiKey=${key}&id=${fileId}`, {})).json()['subsonic-response'];
    assert.deepEqual([sub.status, sub.error.code, /turned off/.test(sub.error.message)], ['failed', 50, true], `OpenSubsonic ${op}`);
  }
  assert.deepEqual(await playRoutes(root), [200, 200], 'admins are not limited');

  // At home only.
  await set(annId, { play: true, remote: false });
  assert.deepEqual(await playRoutes(ann), [200, 200]);
  assert.deepEqual(await playRoutes(ann, AWAY), [403, 403]);
  assert.match((await call('GET', `/api/music/stream/${fileId}`, ann, undefined, AWAY)).json().error, /only play at home/);
  // No header a viewer can send makes them look at home. Without a trusted proxy, anything forwarded counts as away.
  const from = async (headers: Headers, peer?: string) => (await call('GET', `/api/music/stream/${fileId}`, { ...ann, ...headers }, undefined, peer)).statusCode;
  assert.deepEqual([
    await from({ 'x-forwarded-for': AWAY }), await from({ 'x-forwarded-for': '192.168.1.20' }), await from({ 'x-forwarded-for': '192.168.1.20' }, AWAY),
    await from({ 'cf-ray': 'x', 'cf-connecting-ip': '192.168.1.10' }), await from({ 'cf-ray': 'x', 'cf-connecting-ip': '192.168.1.10' }, AWAY), await from({ 'x-real-ip': '10.0.0.5' }),
  ], [403, 403, 403, 403, 403, 403]);
  // Which addresses are home: private networks and this machine; not carrier or overlay ranges, not public IPv6.
  assert.deepEqual([await from({}, '192.168.1.20'), await from({}, '10.1.2.3'), await from({}, 'fd00::1'), await from({}, '::ffff:192.168.1.20')], [200, 200, 200, 200]);
  assert.deepEqual([await from({}, '100.64.1.2'), await from({}, '2001:db8::1'), await from({}, '::ffff:203.0.113.9'), await from({}, 'fc::1'), await from({}, 'fd7a:115c:a1e0::12')], [403, 403, 403, 403, 403]);
  // Behind a reverse proxy named in MUSE_TRUSTED_PROXIES: the viewer is the last forwarded address that is not the proxy.
  process.env.MUSE_TRUSTED_PROXIES = '127.0.0.1, 172.18.0.0/16';
  try {
    assert.deepEqual([
      await from({ 'x-forwarded-for': '192.168.1.20' }), await from({ 'x-forwarded-for': '192.168.1.20, 172.18.0.5' }),
      await from({ 'x-forwarded-for': `192.168.1.20, ${AWAY}` }), await from({ 'x-forwarded-for': AWAY }, '172.18.0.5'),
      await from({}), await from({ 'x-forwarded-for': '192.168.1.20' }, '192.168.1.99'),
    ], [200, 200, 403, 403, 403, 403], 'a made-up first hop, a proxy that says nothing, and a forwarder we were not told about all count as away');
  } finally {
    delete process.env.MUSE_TRUSTED_PROXIES;
  }

  await set(annId, { remote: true, transcode: false });
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, { play: true, remote: true, transcode: false }, 'only what was set is stored');
  await set(annId, { transcode: null });
  assert.deepEqual((await db.query(`select playback from app_user where id = $1`, [annId])).rows[0].playback, { play: true, remote: true }, 'null puts a rule back to its default');
});

test('an invitation carries libraries and playback rules to the account it makes, once', { skip }, async () => {
  await person('host', '{admin}');
  const host = await login('host');
  const lib = async (name: string) => (await db.query(`insert into library (name, kind) values ($1, 'movie') returning id`, [name])).rows[0].id as string;
  const [films, other] = [await lib('Films'), await lib('Other')];

  assert.equal((await call('POST', '/api/invites', host, { libraryIds: ['7b1f4b0e-0000-4000-8000-000000000000'] })).statusCode, 400, 'only libraries that exist');
  assert.equal((await call('POST', '/api/invites', host, { libraryIds: [films], roles: ['admin'] })).statusCode, 400);
  assert.equal((await call('POST', '/api/invites', host, { playback: { play: 'no' } })).statusCode, 400);
  assert.equal((await call('POST', '/api/invites', host, { playback: { downlaod: false } })).statusCode, 400, 'a misspelt rule is refused, not dropped');
  const inv = (await call('POST', '/api/invites', host, { libraryIds: [films, other], playback: { remote: false, download: false } })).json();
  const listed = (await call('GET', '/api/invites', host)).json()[0];
  assert.deepEqual([listed.libraryIds.sort(), listed.playback], [[films, other].sort(), { remote: false, download: false }]);
  await db.query(`delete from library where id = $1`, [other]); // gone before the invitation is used: fewer libraries, never more

  const accepted = await call('POST', `/api/auth/invite/${inv.token}`, {}, { username: 'guest', password: 'a long password' });
  assert.equal(accepted.statusCode, 201);
  const guest = (await call('GET', '/api/me', cookieOf(accepted))).json();
  assert.deepEqual([guest.libraryIds, guest.playback.remote, guest.playback.download], [[films], false, false]);
  assert.equal((await call('POST', `/api/auth/invite/${inv.token}`, {}, { username: 'guest2', password: 'a long password' })).statusCode, 410, 'single use');
  assert.equal((await call('GET', `/api/works/${workId}`, cookieOf(accepted))).statusCode, 404, 'a title outside the invited libraries');

  // An invitation with no libraries named gives every library, as before; a revoked or expired one gives nothing.
  const plain = (await call('POST', '/api/invites', host, {})).json();
  const p = await call('POST', `/api/auth/invite/${plain.token}`, {}, { username: 'plain', password: 'a long password' });
  assert.deepEqual([(await call('GET', '/api/me', cookieOf(p))).json().libraryIds, (await call('GET', '/api/me', cookieOf(p))).json().playback.remote], [null, true]);
  const none = (await call('POST', '/api/invites', host, { libraryIds: [] })).json();
  const n = await call('POST', `/api/auth/invite/${none.token}`, {}, { username: 'nolibs', password: 'a long password' });
  assert.deepEqual((await call('GET', '/api/me', cookieOf(n))).json().libraryIds, [], 'an empty list means no libraries, not all');
  const revoked = (await call('POST', '/api/invites', host, { libraryIds: [films] })).json();
  assert.equal((await call('DELETE', `/api/invites/${revoked.id}`, host)).statusCode, 204);
  assert.equal((await call('POST', `/api/auth/invite/${revoked.token}`, {}, { username: 'late', password: 'a long password' })).statusCode, 410);
  const stale = (await call('POST', '/api/invites', host, { libraryIds: [films] })).json();
  await db.query(`update invite set expires_at = now() - interval '1 minute' where id = $1`, [stale.id]);
  assert.equal((await call('POST', `/api/auth/invite/${stale.token}`, {}, { username: 'later', password: 'a long password' })).statusCode, 410);
  assert.equal((await call('POST', '/api/invites', cookieOf(accepted), {})).statusCode, 403, 'only an admin invites');
});

test('removing a title: admins, and members given the delete role, for titles they may see', { skip }, async () => {
  const calId = await person('cal');
  await person('chief', '{admin}');
  const cal = await login('cal');
  const chief = await login('chief');
  const film = async (cert: string) => (await db.query(`insert into work (kind, title, added_at, metadata) values ('movie', 'To go', now(), $1) returning id`, [{ certification: cert }])).rows[0].id as string;
  const [g, r] = [await film('G'), await film('R')];
  assert.equal((await call('DELETE', `/api/library/${g}`, cal)).statusCode, 403);
  await call('PATCH', `/api/users/${calId}`, chief, { roles: ['request', 'delete'], ratingCap: 'PG' });
  assert.equal((await call('DELETE', `/api/library/${r}`, cal)).statusCode, 404, 'not one they may see');
  assert.equal((await call('DELETE', `/api/library/${g}`, cal)).statusCode, 204);
  assert.equal((await call('DELETE', `/api/users/${calId}`, cal)).statusCode, 403, 'the role removes titles, nothing else');
  assert.equal((await call('DELETE', `/api/library/${r}`, chief)).statusCode, 204);
});
