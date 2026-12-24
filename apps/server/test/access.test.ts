import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { canAccessFile, canAccessWork, canUseMusic, restrictedMayCall } from '../src/access.ts';
import { buildApp } from '../src/app.ts';
import { hashPassword, type User } from '../src/auth.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('access')); });
after(async () => { if (url) await drop(); });

const MARKER = 'Zyxquorn Secret Cut';
const SECRET_PATH = '/vault/zyxquorn-secret.mkv';

test('someone limited to chosen libraries cannot list, fetch or stream a title outside them, on any route', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  const user = async (name: string, roles: string) =>
    (await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0].id as string;
  const adminId = await user('admin', '{admin}');
  const mumId = await user('mum', '{request}');
  const guestId = await user('guest', '{request}');
  const noneId = await user('none', '{request}');

  // Two film libraries and one music library, each with a folder.
  const library = async (name: string, kind: string) => (await db.query(`insert into library (name, kind) values ($1, $2) returning id`, [name, kind])).rows[0].id as string;
  const folder = async (path: string, kind: string, libraryId: string) =>
    (await db.query(`insert into root_folder (path, kind, library_id) values ($1, $2, $3) returning id`, [path, kind, libraryId])).rows[0].id as string;
  const films = await library('Films', 'movie');
  const vault = await library('Vault', 'movie');
  const music = await library('Records', 'music');
  const filmsFolder = await folder('/films', 'movie', films);
  const vaultFolder = await folder('/vault', 'movie', vault);
  const musicFolder = await folder('/records', 'music', music);
  const title = async (kind: string, name: string, rootFolderId: string | null, path: string) => {
    const id = (await db.query(`insert into work (kind, title, root_folder_id, added_at) values ($1, $2, $3, now()) returning id`, [kind, name, rootFolderId])).rows[0].id as string;
    const fileId = (await db.query(`insert into file (work_id, path, size) values ($1, $2, 1) returning id`, [id, path])).rows[0].id as string;
    return { id, fileId };
  };
  const open = await title('movie', 'Open Film', filmsFolder, '/films/open.mkv');
  const secret = await title('movie', MARKER, vaultFolder, SECRET_PATH);
  await db.query(`update work set tags = '{vault-only-tag}', genres = '{Vaultcore}', year = 1931 where id = $1`, [secret.id]);
  await db.query(`update work set year = 2020 where id = $1`, [open.id]);
  const loose = await title('movie', 'No Folder Film', null, '/elsewhere/loose.mkv');
  await title('artist', 'An Artist', musicFolder, '/records/a.flac');

  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const admin = await as('admin');
  const patch = (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/users/${id}`, headers: admin, payload });

  // ----- the admin API -----
  assert.equal((await patch(guestId, { libraryAccess: 'selected', libraryIds: [films] })).statusCode, 200);
  assert.equal((await patch(noneId, { libraryAccess: 'selected', libraryIds: [] })).statusCode, 200);
  assert.equal((await patch(guestId, { libraryAccess: 'selected', libraryIds: [randomUUID()] })).statusCode, 400, 'an unknown library is refused');
  assert.equal((await patch(adminId, { libraryAccess: 'selected', libraryIds: [films] })).statusCode, 400, 'an admin cannot be restricted');
  assert.equal((await patch(mumId, { roles: ['admin'], libraryAccess: 'selected', libraryIds: [films] })).statusCode, 400, 'nor someone being made one');
  assert.equal((await patch(noneId, { libraryAccess: 'all', username: 'guest' })).statusCode, 409);
  assert.equal((await db.query(`select library_access from app_user where id = $1`, [noneId])).rows[0].library_access, 'selected', 'a change that fails changes nothing');
  const listed = (await app.inject({ url: '/api/users', headers: admin })).json() as { username: string; libraryAccess: string; libraryIds: string[] | null }[];
  const row = (n: string) => listed.find((u) => u.username === n)!;
  assert.deepEqual([row('guest').libraryAccess, row('guest').libraryIds], ['selected', [films]]);
  assert.deepEqual([row('mum').libraryAccess, row('mum').libraryIds], ['all', null]);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/users/${guestId}`, headers: await as('mum'), payload: { libraryAccess: 'all' } })).statusCode, 403, 'only an admin grants access');

  const guest = await as('guest');
  const none = await as('none');
  const mum = await as('mum');
  const get = (u: string, headers: { cookie: string }) => app.inject({ url: u, headers });
  const titles = (rows: { title: string }[]) => rows.map((r) => r.title).sort();

  // ----- browse and search -----
  assert.deepEqual(titles((await get('/api/library', guest)).json()), ['Open Film']);
  assert.deepEqual(titles((await get('/api/library', none)).json()), []);
  assert.equal((await get('/api/library', mum)).json().length, 4, 'no restriction: everything, as before');
  assert.deepEqual(titles((await get('/api/library/index', guest)).json()), ['Open Film']);
  assert.deepEqual(titles((await get('/api/library/search?limit=50', guest)).json()), ['Open Film']);
  assert.deepEqual(titles((await get('/api/library/search?q=Zyxquorn', guest)).json()), []);
  const page = (await get('/api/library/page?type=movie', guest)).json();
  assert.deepEqual([page.total, titles(page.items)], [1, ['Open Film']]);
  assert.deepEqual([page.decades, page.genres, page.tags], [[2020], [], []], 'filters offer nothing from hidden titles');
  // An API key carries the same limit as the session.
  await db.query(`update app_user set api_key = $2 where id = $1`, [guestId, createHash('sha256').update('guest-key').digest('hex')]);
  const byKey = { 'x-api-key': 'guest-key' };
  assert.deepEqual(titles((await app.inject({ url: '/api/library', headers: byKey })).json()), ['Open Film']);
  assert.equal((await app.inject({ url: `/api/works/${secret.id}`, headers: byKey })).statusCode, 404);
  assert.equal((await app.inject({ url: '/api/stats', headers: byKey })).statusCode, 403);
  assert.deepEqual((await get('/api/libraries', guest)).json().map((l: { name: string }) => l.name), ['Films'], 'only their libraries are named');
  assert.equal((await get(`/api/libraries/${vault}`, guest)).statusCode, 404);
  assert.deepEqual((await get('/api/libraries', none)).json(), []);

  // ----- detail, streams, watch state, playback: the hidden title, a title in no library, and a guessed id -----
  for (const t of [secret, loose, { id: randomUUID(), fileId: randomUUID() }]) {
    for (const u of [`/api/works/${t.id}`, `/api/works/${t.id}/streams`, `/api/works/${t.id}/watch-state`, `/api/works/${t.id}/rating`, `/api/files/${t.fileId}/streams`, `/api/files/${t.fileId}/keyframes`]) {
      assert.equal((await get(u, guest)).statusCode, 404, `GET ${u}`);
    }
    assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${t.id}/watched`, headers: guest, payload: { watched: true } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'PUT', url: `/api/works/${t.id}/rating`, headers: guest, payload: { rating: 5 } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/playback/sessions', headers: guest, payload: { fileId: t.fileId } })).statusCode, 404);
    // Muse's own player: what to play, where it can be played, and its subtitles.
    for (const u of [`/api/video/play/${t.id}`, `/api/works/${t.id}/play`, `/api/video/files/${t.fileId}/subtitles`, `/api/video/files/${t.fileId}/subtitles/e2.vtt`]) {
      assert.equal((await get(u, guest)).statusCode, 404, `GET ${u}`);
    }
  }
  assert.equal((await get(`/api/video/play/${open.id}`, guest)).json().file.id, open.fileId, 'the player works for a title in their libraries');
  assert.deepEqual((await get(`/api/works/${open.id}/play`, guest)).json().map((l: { kind: string }) => l.kind), ['muse']);
  assert.equal((await get(`/api/video/files/${open.fileId}/subtitles`, guest)).statusCode, 200);
  assert.equal((await get(`/api/video/play/${open.id}`, none)).statusCode, 404);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/me/play-target', headers: guest, payload: { target: 'plex' } })).statusCode, 200, 'their own setting');
  assert.deepEqual((await get('/api/me/play-target', guest)).json(), { target: 'plex' });
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/me/playback-preferences', headers: guest, payload: { subtitleMode: 'always' } })).statusCode, 200, 'their own playback choices');
  assert.equal((await get('/api/me/playback-preferences', guest)).json().account.subtitleMode, 'always');
  assert.equal((await get(`/api/works/${open.id}`, guest)).statusCode, 200);
  assert.equal((await get(`/api/works/${open.id}`, none)).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/playback/sessions', headers: guest, payload: { fileId: open.fileId } })).statusCode, 201);
  assert.equal((await get(`/api/works/${secret.id}`, mum)).statusCode, 200);

  // ----- video: the stream, a signed link and the playback decision -----
  const profile = { containers: ['mkv'], video: [{ codec: 'h264' }], audio: [{ codec: 'aac' }] };
  for (const f of [secret.fileId, loose.fileId, randomUUID()]) {
    assert.equal((await get(`/api/video/files/${f}/stream`, guest)).statusCode, 404);
    assert.equal((await app.inject({ method: 'HEAD', url: `/api/video/files/${f}/stream`, headers: guest })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: `/api/video/files/${f}/stream-url`, headers: guest })).statusCode, 404);
    assert.equal((await app.inject({ method: 'POST', url: '/api/playback/decision', headers: guest, payload: { fileId: f, profile } })).statusCode, 404);
  }
  assert.deepEqual((await get(`/api/video/files/${open.fileId}/stream`, guest)).json(), { error: 'The file is missing on disk' }, 'allowed: it gets as far as the disk');
  const link = (await app.inject({ method: 'POST', url: `/api/video/files/${open.fileId}/stream-url`, headers: guest })).json().url as string;
  assert.equal((await app.inject({ url: link })).statusCode, 404, 'a signed link for a file they may play reaches the disk');
  // A link is checked against the person's access when it is used: one for a hidden file is refused even with a good signature.
  const { signedStreamUrl } = await import('../src/video.ts');
  assert.equal((await app.inject({ url: (await signedStreamUrl(db, secret.fileId, guestId))!.url })).statusCode, 403);
  assert.equal((await app.inject({ url: (await signedStreamUrl(db, secret.fileId, mumId))!.url })).statusCode, 404, 'unrestricted: reaches the disk');

  // ----- the one check the stream endpoint calls -----
  const viewer = async (id: string) => (await app.inject({ url: '/api/me', headers: id === guestId ? guest : id === noneId ? none : mum })).json() as User;
  const g = await viewer(guestId);
  assert.deepEqual(g.libraryIds, [films]);
  assert.equal(await canAccessFile(db, g, open.fileId), true);
  assert.equal(await canAccessFile(db, g, secret.fileId), false);
  assert.equal(await canAccessFile(db, g, loose.fileId), false, 'a title in no library is hidden from a restricted person');
  assert.equal(await canAccessFile(db, g, randomUUID()), false);
  assert.equal(await canAccessFile(db, g, `${secret.fileId}' or true --`), false);
  assert.equal(await canAccessWork(db, g, secret.id), false);
  assert.equal(await canAccessFile(db, await viewer(noneId), open.fileId), false);
  assert.equal(await canAccessFile(db, await viewer(mumId), secret.fileId), true);
  assert.equal(await canAccessFile(db, undefined, secret.fileId), true, 'setup mode and internal callers see everything');
  // A rating limit goes through the same check.
  await db.query(`update work set metadata = jsonb_build_object('certification', 'R') where id = $1`, [open.id]);
  assert.equal(await canAccessFile(db, { ...g, ratingCap: 'PG' }, open.fileId), false);
  assert.equal(await canAccessFile(db, { ...g, ratingCap: 'R' }, open.fileId), true);

  // ----- every route the server has: nothing answers a restricted person with the hidden title -----
  const spec = (await app.inject({ url: '/api/openapi.json', headers: admin })).json() as { paths: Record<string, Record<string, unknown>> };
  const routes = Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => ({ path, method: method.toUpperCase() })));
  assert.ok(routes.length > 200, 'the sweep sees the whole API');
  const leaks: string[] = [];
  let refused = 0;
  for (const { path, method } of routes) {
    if (/^\/api\/auth\//.test(path) && method !== 'GET') continue; // would sign the guest out or change their password
    if (/^\/api\/music\//.test(path)) continue; // long-lived streams; covered by the music rule below
    for (const id of [secret.id, secret.fileId]) {
      const res = await app.inject({ method: method as 'GET', url: path.replace(/\{[^}]+\}/g, id), headers: guest, ...(method === 'GET' ? {} : { payload: {} }) });
      if (res.statusCode === 403) refused++;
      if (res.body.includes(MARKER) || res.body.includes(SECRET_PATH)) leaks.push(`${method} ${path} (${res.statusCode})`);
      if (/\{/.test(path) && res.statusCode >= 200 && res.statusCode < 300 && !/^\/api\/(libraries|playback|auth)\//.test(path)) leaks.push(`${method} ${path} answered ${res.statusCode} for a hidden id`);
    }
  }
  assert.deepEqual(leaks, []);
  assert.ok(refused > 200, 'routes that are not on the list are refused outright');
  assert.equal((await get('/api/calendar', guest)).statusCode, 403);
  assert.equal((await get('/api/stats', guest)).statusCode, 403);
  assert.equal((await get('/api/users', guest)).statusCode, 403);
  // Their own devices are theirs to see and sign out; the sign-in log and signing others out are not.
  assert.equal((await get('/api/devices', guest)).statusCode, 200);
  assert.equal((await get('/api/activity/sign-ins', guest)).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/users/${guestId}/sign-out`, headers: guest })).statusCode, 403);
  assert.equal(restrictedMayCall('GET', '/api/some/new/route'), 'deny', 'a new route is closed until it is listed');
  assert.equal(restrictedMayCall('HEAD', '/api/library'), 'allow');
  assert.equal(restrictedMayCall('DELETE', '/api/works/:id'), 'deny');

  // ----- music: all of it or none of it -----
  assert.equal(await canUseMusic(db, g), false);
  const tapes = await library('Tapes', 'music');
  assert.equal((await patch(guestId, { libraryIds: [films, music] })).statusCode, 200);
  assert.deepEqual(titles((await get('/api/library', guest)).json()), ['Open Film'], 'one of two music libraries: no music, in lists too');
  assert.equal((await get('/api/music/overview', guest)).statusCode, 403);
  await db.query(`delete from library where id = $1`, [tapes]);
  assert.deepEqual(titles((await get('/api/library', guest)).json()), ['An Artist', 'Open Film']);
  assert.equal((await patch(guestId, { libraryIds: [films] })).statusCode, 200);
  assert.equal((await get('/api/music/overview', guest)).statusCode, 403);
  // (the sweep above called POST /api/me/api-key, which issued a new key)
  await db.query(`update app_user set api_key = $2 where id = $1`, [guestId, createHash('sha256').update('guest-key').digest('hex')]);
  const ping = async () => (await app.inject({ url: '/rest/ping.view?f=json&apiKey=guest-key' })).json()['subsonic-response'] as { status: string; error?: { code: number } };
  assert.deepEqual([(await ping()).status, (await ping()).error?.code], ['failed', 50], 'the music apps API applies the same rule');
  assert.equal((await patch(guestId, { libraryIds: [films, music] })).statusCode, 200);
  assert.notEqual((await get('/api/music/overview', guest)).statusCode, 403);
  assert.equal((await ping()).status, 'ok');
  const cover = (id: string) => app.inject({ url: `/rest/getCoverArt.view?f=json&apiKey=guest-key&id=${id}` });
  assert.equal((await cover(secret.id)).statusCode, 404, 'cover art answers for music only');
  const star = async (id: string) => (await app.inject({ url: `/rest/star.view?f=json&apiKey=guest-key&id=${id}` })).json()['subsonic-response'].status as string;
  assert.equal(await star(secret.id), 'failed', 'starring cannot rate a hidden title');
  assert.equal((await db.query(`select 1 from user_rating where work_id = $1`, [secret.id])).rowCount, 0);

  // ----- revoking takes effect on the next request; lifting the restriction restores everything -----
  assert.equal((await patch(guestId, { libraryIds: [music] })).statusCode, 200);
  assert.equal((await get(`/api/works/${open.id}`, guest)).statusCode, 404);
  assert.equal((await app.inject({ url: link })).statusCode, 403, 'a signed link made earlier stops working too');
  assert.equal((await patch(guestId, { libraryAccess: 'all' })).statusCode, 200);
  assert.equal((await get(`/api/works/${secret.id}`, guest)).statusCode, 200);
  assert.equal((await get('/api/calendar', guest)).statusCode, 200);
  // Deleting a library removes the grant, never widens access.
  assert.equal((await patch(guestId, { libraryAccess: 'selected', libraryIds: [films] })).statusCode, 200);
  // The newsletter is built for the reader's libraries.
  const { buildNewsletterPayload } = await import('../src/newsletter.ts');
  const { getNewsletterConfig } = await import('../src/newsletter.ts');
  const news = JSON.stringify(await buildNewsletterPayload(db, await getNewsletterConfig(db), { libraries: [films] }));
  assert.ok(news.includes('Open Film') && !news.includes(MARKER), 'the newsletter leaves hidden titles out');
  assert.ok(JSON.stringify(await buildNewsletterPayload(db, await getNewsletterConfig(db), {})).includes(MARKER));
  await db.query(`update work set root_folder_id = null where root_folder_id = $1`, [filmsFolder]);
  await db.query(`delete from root_folder where id = $1`, [filmsFolder]);
  await db.query(`delete from library where id = $1`, [films]);
  assert.deepEqual((await get('/api/library', guest)).json(), []);
  // With no music library at all, a restricted person has no music routes.
  await db.query(`update work set root_folder_id = null where root_folder_id = $1`, [musicFolder]);
  await db.query(`delete from root_folder where id = $1`, [musicFolder]);
  await db.query(`delete from library where kind = 'music'`);
  assert.equal(await canUseMusic(db, { ...g, libraryIds: [] }), false);
  assert.equal((await get('/api/music/overview', guest)).statusCode, 403);
  await app.close();
});

test('upgrading leaves every existing account with access to all libraries', { skip }, async () => {
  const old = await testDb('access_upgrade', {
    migration: '0060_library_access.sql',
    seed: async (c) => { await c.query(`insert into app_user (username, roles, rating_cap) values ('before', '{request}', 'PG'), ('boss', '{admin}', null)`); },
  });
  try {
    const { rows } = await old.db.query(`select username, library_access, rating_cap from app_user order by username`);
    assert.deepEqual(rows, [{ username: 'before', library_access: 'all', rating_cap: 'PG' }, { username: 'boss', library_access: 'all', rating_cap: null }]);
    assert.equal((await old.db.query(`select 1 from user_library`)).rowCount, 0);
  } finally {
    await old.drop();
  }
});
