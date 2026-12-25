import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { canAccessFile, canAccessWork, canUseMusic, PAGE_ROUTES, restrictedMayCall } from '../src/access.ts';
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

  // Each person's Home layout is their own, a limited person may keep one too, and only rows Muse knows are stored.
  const home = (headers: { cookie: string }, method: 'PUT' | 'DELETE', payload?: object) => app.inject({ method, url: '/api/me/home', headers, ...(payload ? { payload } : {}) });
  assert.equal((await get('/api/me/home', guest)).json(), null, 'nothing saved: the usual Home');
  const mine = { order: ['recent', 'continue'], hidden: ['discover'], shown: ['collections'] };
  assert.equal((await home(guest, 'PUT', mine)).statusCode, 200);
  assert.deepEqual([(await get('/api/me/home', guest)).json(), (await get('/api/me/home', mum)).json()], [mine, null]);
  assert.equal((await home(guest, 'PUT', { order: ['recent', 'recent'], hidden: [], shown: [] })).statusCode, 400, 'a row twice');
  assert.equal((await home(guest, 'PUT', { order: ['somewhere'], hidden: [], shown: [] })).statusCode, 400, 'a row Muse does not have');
  assert.equal((await home(guest, 'DELETE')).statusCode, 200);
  assert.equal((await get('/api/me/home', guest)).json(), null, 'back to the usual Home');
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
    for (const u of [`/api/video/play/${t.id}`, `/api/works/${t.id}/play`, `/api/video/files/${t.fileId}/subtitles`, `/api/video/files/${t.fileId}/subtitles/e2.vtt`,
      `/api/video/files/${t.fileId}/markers`, `/api/video/files/${t.fileId}/trickplay`, `/api/video/files/${t.fileId}/trickplay/0.jpg`]) {
      assert.equal((await get(u, guest)).statusCode, 404, `GET ${u}`);
    }
  }
  assert.equal((await get(`/api/video/play/${open.id}`, guest)).json().file.id, open.fileId, 'the player works for a title in their libraries');
  assert.deepEqual((await get(`/api/works/${open.id}/play`, guest)).json().map((l: { kind: string }) => l.kind), ['muse']);
  assert.equal((await get(`/api/video/files/${open.fileId}/subtitles`, guest)).statusCode, 200);
  assert.deepEqual((await get(`/api/video/files/${open.fileId}/markers`, guest)).json(), { fixed: [], chapters: [], segments: [] });
  assert.equal((await get(`/api/video/files/${open.fileId}/trickplay`, guest)).json().ready, false);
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
    if (path === '/api/playback/events') continue; // a stream that never ends; what it tells a limited person is in playback-api-downloads-events.test.ts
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
  // The menus leave out exactly the pages whose route is refused, for everyone and every kind of limit.
  const menus = async (who: string, headers: typeof guest) => {
    const { closedPages } = (await get('/api/auth/status', headers)).json() as { closedPages: string[] };
    for (const [page, route] of Object.entries(PAGE_ROUTES)) {
      const { statusCode } = await get(route, headers);
      assert.notEqual(statusCode, 404, `${route} is a route`);
      assert.equal(closedPages.includes(page), statusCode === 403, `${who} ${page}`);
    }
    return closedPages;
  };
  for (const [who, headers] of Object.entries({ guest, none, mum, admin })) await menus(who, headers);
  assert.equal((await patch(mumId, { ratingCap: 'PG' })).statusCode, 200);
  assert.deepEqual(await menus('a rating limit', mum), ['/stats']);
  assert.equal((await patch(mumId, { ratingCap: null, parental: { blockedTags: ['late'] } })).statusCode, 200);
  assert.ok(!(await menus('a blocked tag', mum)).includes('/music'), 'a blocked tag does not close music');
  assert.equal((await patch(mumId, { parental: { blockedTags: null } })).statusCode, 200);
  assert.deepEqual(await menus('no limit', mum), []);
  assert.equal((await get('/api/stats', guest)).statusCode, 403);
  assert.equal((await get('/api/users', guest)).statusCode, 403);
  // Their own devices are theirs to see and sign out; the sign-in log and signing others out are not.
  assert.equal((await get('/api/devices', guest)).statusCode, 200);
  assert.equal((await get('/api/activity/sign-ins', guest)).statusCode, 403);
  // Whether Home is built from the library is one yes or no: a restricted person reads it, only an admin sets it.
  // Never chosen: a server with nothing to fetch titles with shows its own library.
  assert.deepEqual((await get('/api/settings/home', guest)).json(), { libraryOnly: true });
  // Folder scans in progress are the admin's to watch.
  assert.equal((await get('/api/library/scans', guest)).statusCode, 403);
  assert.deepEqual(Object.keys((await get('/api/library/scans', admin)).json()), ['folders', 'matching']);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/home', headers: guest, payload: { libraryOnly: true } })).statusCode, 403);
  assert.deepEqual((await app.inject({ method: 'PUT', url: '/api/settings/home', headers: admin, payload: { libraryOnly: true } })).json(), { libraryOnly: true });
  assert.deepEqual((await get('/api/settings/home', guest)).json(), { libraryOnly: true });
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/home', headers: admin, payload: { libraryOnly: 'yes' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/home', headers: admin, payload: { libraryOnly: false } })).statusCode, 200);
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

test('a TV signed in by someone with limits reaches nothing outside them through the Playback API', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  const HIDDEN = 'Quillfeather Hidden Reel';
  const one = async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows[0].id as string;
  const user = (name: string, extra = '') => one(`insert into app_user (username, password_hash, roles${extra ? ', rating_cap' : ''}) values ($1, $2, '{request}'${extra ? `, '${extra}'` : ''}) returning id`, [name, pw]);
  const lounge = await one(`insert into library (name, kind) values ('Lounge', 'movie') returning id`, []);
  const attic = await one(`insert into library (name, kind) values ('Attic', 'series') returning id`, []);
  const loungeFolder = await one(`insert into root_folder (path, kind, library_id) values ('/lounge', 'movie', $1) returning id`, [lounge]);
  const atticFolder = await one(`insert into root_folder (path, kind, library_id) values ('/attic', 'series', $1) returning id`, [attic]);
  const film = async (name: string, folder: string, cert: string) => {
    const id = await one(`insert into work (kind, title, root_folder_id, added_at, metadata) values ('movie', $1, $2, now(), $3) returning id`, [name, folder, JSON.stringify({ certification: cert })]);
    return { id, fileId: await one(`insert into file (work_id, path, size) values ($1, $2, 1) returning id`, [id, `/lounge/${name}.mkv`]) };
  };
  const gentle = await film('Lounge Gentle Film', loungeFolder, 'G');
  const harsh = await film(`${HIDDEN} Harsh`, loungeFolder, 'R');
  // A show in the other library, with an episode and its file.
  const show = await one(`insert into work (kind, title, root_folder_id, added_at) values ('series', $1, $2, now()) returning id`, [`${HIDDEN} Show`, atticFolder]);
  const ep = await one(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, '{"aired": {"season": 1, "episode": 1}}') returning id`, [show, `${HIDDEN} Episode`]);
  const epFile = await one(`insert into file (work_id, unit_ids, path, size) values ($1, array[$2::uuid], '/attic/hidden-s01e01.mkv', 1) returning id`, [show, ep]);

  const kid = await user('tv-kid');          // limited to the Lounge library
  const teen = await user('tv-teen', 'PG');  // every library, nothing rated above PG
  await user('tv-parent');
  await db.query(`update app_user set library_access = 'selected' where id = $1`, [kid]);
  await db.query(`insert into user_library (user_id, library_id) values ($1, $2)`, [kid, lounge]);
  // Both have history with titles they may no longer see: it must not come back through a shelf.
  for (const id of [kid, teen]) {
    await db.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, 120000, 6000000)`, [id, harsh.id]);
    await db.query(`insert into watch_state (user_id, work_id, unit_id, position_ms, duration_ms) values ($1, $2, $3, 120000, 6000000)`, [id, show, ep]);
  }
  // The teen left a film they may still see part way through a week ago, and since then twenty films now hidden from
  // them: the shelf is the newest twenty of what they may see, so the film is still on it.
  await db.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms, updated_at) values ($1, $2, 120000, 6000000, now() - interval '7 days')`, [teen, gentle.id]);
  for (let n = 0; n < 20; n++) {
    const more = await film(`${HIDDEN} Harsh ${n}`, loungeFolder, 'R');
    await db.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, 120000, 6000000)`, [teen, more.id]);
  }

  // Each signs a TV in by code, as a client would.
  const tvFor = async (who: string) => {
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
    const started = (await app.inject({ method: 'POST', url: '/api/v1/auth/device/start', payload: { clientDeviceId: `tv-${who}`, deviceName: `${who} TV`, platform: 'androidtv' } })).json();
    assert.equal((await app.inject({ method: 'POST', url: '/api/v1/devices/sign-in/approve', headers: { cookie }, payload: { userCode: started.userCode } })).statusCode, 200, `${who} may sign a TV in`);
    const got = (await app.inject({ method: 'POST', url: '/api/v1/auth/device/poll', payload: { deviceCode: started.deviceCode } })).json();
    return { authorization: `Bearer ${got.accessToken}` };
  };
  const [kidTv, teenTv, parentTv] = [await tvFor('tv-kid'), await tvFor('tv-teen'), await tvFor('tv-parent')];
  type Tv = { authorization: string };
  const get = (u: string, headers: Tv) => app.inject({ url: u, headers });
  const post = (u: string, headers: Tv, payload: object) => app.inject({ method: 'POST', url: u, headers, payload });
  const profile = { containers: ['mkv'], video: [{ codec: 'h264' }], audio: [{ codec: 'aac' }] };

  // The parent's TV sees all of it, so the checks below are not passing on an empty server.
  const all = JSON.stringify([(await get('/api/v1/playback/home', parentTv)).json(), (await get('/api/v1/playback/libraries', parentTv)).json(), (await get(`/api/v1/playback/search?q=${encodeURIComponent(HIDDEN)}`, parentTv)).json()]);
  assert.ok(all.includes(`${HIDDEN} Harsh`) && all.includes(`${HIDDEN} Show`) && all.includes('Attic'));
  assert.equal((await get(`/api/v1/playback/episodes/${ep}`, parentTv)).statusCode, 200);

  for (const [name, tv, hidden] of [['kid', kidTv, [show]], ['teen', teenTv, [harsh.id]]] as const) {
    // Everything the device can list, in one string: no hidden title, episode or library name appears anywhere in it.
    const lists = [
      '/api/v1/playback/home', '/api/v1/playback/continue', '/api/v1/playback/next-up', '/api/v1/playback/libraries',
      `/api/v1/playback/libraries/${lounge}/titles`, `/api/v1/playback/search?q=${encodeURIComponent(HIDDEN)}`, '/api/v1/playback/search?q=e',
      '/api/v1/library', '/api/v1/library/index', '/api/v1/library/page?type=movie', '/api/v1/library/page?type=tv', `/api/v1/library/search?q=${encodeURIComponent(HIDDEN)}`,
    ];
    let seen = '';
    for (const u of lists) {
      const r = await get(u, tv);
      assert.equal(r.statusCode, 200, `${name} ${u}`);
      seen += r.body;
    }
    assert.ok(seen.includes('Lounge Gentle Film'), `${name} still sees what they may`);
    const leaked = name === 'kid' ? [`${HIDDEN} Show`, `${HIDDEN} Episode`, 'Attic'] : [`${HIDDEN} Harsh`];
    for (const word of leaked) assert.ok(!seen.includes(word), `${name} must not see "${word}"`);
    // By id, guessed or remembered: the same answer as an id that does not exist.
    for (const id of hidden) {
      assert.equal((await get(`/api/v1/playback/titles/${id}`, tv)).statusCode, 404, `${name} title`);
      assert.equal((await get(`/api/v1/playback/titles/${id}/seasons/1`, tv)).statusCode, 404, `${name} season`);
      assert.equal((await post('/api/v1/playback/plan', tv, { titleId: id, profile })).statusCode, 404, `${name} plan`);
      assert.equal((await get(`/api/v1/works/${id}`, tv)).statusCode, 404, `${name} work`);
      assert.equal((await get(`/api/v1/video/play/${id}`, tv)).statusCode, 404, `${name} play target`);
    }
    const file = name === 'kid' ? epFile : harsh.fileId;
    assert.equal((await get(`/api/v1/video/files/${file}/stream`, tv)).statusCode, 404, `${name} stream`);
    assert.equal((await post(`/api/v1/video/files/${file}/stream-url`, tv, {})).statusCode, 404, `${name} signed link`);
    assert.equal((await get(`/api/v1/video/files/${file}/subtitles`, tv)).statusCode, 404, `${name} subtitles`);
    assert.equal((await post('/api/v1/playback/decision', tv, { fileId: file, profile })).statusCode, 404, `${name} decision`);
    assert.equal((await post('/api/v1/playback/sessions', tv, { fileId: file })).statusCode, 404, `${name} session`);
  }
  const shelf = (await get('/api/v1/playback/continue', teenTv)).json() as { items: { title: string }[] };
  assert.deepEqual(shelf.items.map((i) => i.title), ['Lounge Gentle Film'], 'history of titles now hidden does not crowd out what they may still watch');
  // The older shelf (a rating limit alone does not close it) leaves the hidden titles out too.
  const older = await get('/api/v1/me/continue', teenTv);
  assert.deepEqual([older.statusCode, (older.json() as { workId: string }[]).map((l) => l.workId)], [200, [gentle.id]]);
  // The kid is limited by library: the other library's page and its episode are not there for them.
  assert.equal((await get(`/api/v1/playback/libraries/${attic}/titles`, kidTv)).statusCode, 404);
  assert.equal((await get(`/api/v1/playback/episodes/${ep}`, kidTv)).statusCode, 404);
  assert.equal((await post('/api/v1/playback/plan', kidTv, { titleId: gentle.id, episodeId: ep, profile })).statusCode, 404, 'an episode of another show is not reached through a title they may see');
  // And a device token is no way round the routes a limited person may not call at all.
  assert.equal((await get('/api/v1/users', kidTv)).statusCode, 403);
  assert.equal((await get('/api/v1/me/continue', kidTv)).statusCode, 403, 'the unscoped shelf stays closed to them');
  // A rating limit alone leaves most of the server open to the teen, so the routes that take no account of limits are
  // closed to them, and the ones that take a title by id treat a hidden one as an id that does not exist.
  for (const u of ['/api/franchises', '/api/household/dropping-today', '/api/tv/season-pack-candidates', '/api/tags', '/api/now-playing', '/api/stats', '/api/stats/wrapped', '/api/stats/music', '/api/quality/targets', '/api/smart-collections']) {
    assert.equal((await get(`/api/v1${u.slice(4)}`, teenTv)).statusCode, 403, `teen ${u}`);
    assert.notEqual((await get(`/api/v1${u.slice(4)}`, parentTv)).statusCode, 403, `parent ${u}`);
  }
  assert.equal((await post('/api/v1/franchises/1/request-missing', teenTv, {})).statusCode, 403);
  await db.query(`update app_user set roles = '{request,create_issues}' where username = 'tv-teen'`);
  assert.equal((await post('/api/v1/issues', teenTv, { workId: harsh.id, kind: 'video', message: 'what is this?' })).statusCode, 404, 'a report cannot be used to learn a hidden title');
  assert.equal((await post('/api/v1/issues', teenTv, { workId: gentle.id, kind: 'video', message: 'it stutters' })).statusCode, 201);
  // A report made before the limit was set no longer names its title, and where a file is on disk is not for members.
  await db.query(`insert into issue (work_id, file_id, user_id, kind, message) values ($1, $2, $3, 'video', 'from before'), ($4, $5, $3, 'audio', 'quiet')`, [harsh.id, harsh.fileId, teen, gentle.id, gentle.fileId]);
  const mine = await get('/api/v1/issues', teenTv);
  assert.ok(!mine.body.includes(HIDDEN) && !mine.body.includes('/lounge/'));
  assert.equal((mine.json() as { filePath: string | null }[]).length, 2);
  assert.ok((await get('/api/v1/issues', parentTv)).statusCode === 200);
  // Their history stays open to them: their own plays, of titles they may still see (the query applies the limit).
  const plays = await get('/api/v1/history', teenTv);
  assert.deepEqual([plays.statusCode, plays.body.includes(HIDDEN)], [200, false]);
  const night = await post('/api/v1/movie-night/sessions', teenTv, { candidateWorkIds: [gentle.id, harsh.id] });
  assert.deepEqual([night.statusCode, night.body.includes(HIDDEN)], [400, false], 'a hidden title is not a candidate and is not named back');
  // On someone else's ballot the teen may vote for what they may see, not for the rest, and the answer to their vote
  // names neither the hidden title others voted for nor a winner among them.
  const ballot = (await post('/api/v1/movie-night/sessions', parentTv, { candidateWorkIds: [gentle.id, harsh.id] })).json() as { id: string };
  assert.equal((await post(`/api/v1/movie-night/sessions/${ballot.id}/vote`, parentTv, { workId: harsh.id })).statusCode, 200);
  assert.equal((await post(`/api/v1/movie-night/sessions/${ballot.id}/vote`, teenTv, { workId: harsh.id })).statusCode, 403);
  const voted = await post(`/api/v1/movie-night/sessions/${ballot.id}/vote`, teenTv, { workId: gentle.id });
  assert.deepEqual([voted.statusCode, voted.body.includes(harsh.id), voted.body.includes(gentle.id)], [200, false, true]);
  // A library's count is of what the person may see: the teen's Lounge has one film, the parent's has the hidden ones too.
  const counts = async (tv: Tv) => ((await get('/api/v1/libraries', tv)).json() as { id: string; works: number }[]).find((l) => l.id === lounge)!.works;
  assert.equal(await counts(teenTv), 1);
  assert.ok(await counts(parentTv) > 1);
  // Scrub previews are open to someone limited by library, for a file they may play (404 here: none made for this one).
  assert.notEqual((await get(`/api/v1/video/files/${gentle.fileId}/trickplay`, kidTv)).statusCode, 403);
  assert.equal((await get(`/api/v1/video/files/${epFile}/trickplay`, kidTv)).statusCode, 404);
  // Someone given no libraries at all sees none, not all of them.
  await user('tv-nobody');
  await db.query(`update app_user set library_access = 'selected' where username = 'tv-nobody'`);
  const nobodyTv = await tvFor('tv-nobody');
  assert.deepEqual((await get('/api/v1/playback/libraries', nobodyTv)).json(), { libraries: [] });
  assert.deepEqual((await get('/api/v1/playback/home', nobodyTv)).json(), { rows: [] });
  assert.equal((await get(`/api/v1/playback/titles/${gentle.id}`, nobodyTv)).statusCode, 404);
  // A tag the person may not watch hides the title here as everywhere else.
  await user('tv-tagged');
  await db.query(`update app_user set parental = '{"blockedTags": ["spooky"]}' where username = 'tv-tagged'`);
  await db.query(`update work set tags = '{spooky}' where id = $1`, [gentle.id]);
  const taggedTv = await tvFor('tv-tagged');
  assert.ok(!(await get('/api/v1/playback/search?q=Lounge', taggedTv)).body.includes('Lounge Gentle Film'));
  assert.equal((await get(`/api/v1/playback/titles/${gentle.id}`, taggedTv)).statusCode, 404);
  assert.equal((await post('/api/v1/playback/plan', taggedTv, { titleId: gentle.id, profile })).statusCode, 404);
  await db.query(`update work set tags = '{}' where id = $1`, [gentle.id]);
  // Movie night goes by a person's full limits, not only a US rating: a film rated G in the US and 18 in the country
  // whose ratings limit this person is not picked for them, and is left out of a ballot they are shown.
  const abroad = await film(`${HIDDEN} Abroad`, loungeFolder, 'G');
  await db.query(`insert into external_id (work_id, provider, namespace, value, status) values ($1, 'tmdb', 'movie', '990018', 'current')`, [abroad.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '990018', $1)`,
    [JSON.stringify({ release_dates: { results: [{ iso_3166_1: 'GB', release_dates: [{ certification: '18' }] }, { iso_3166_1: 'US', release_dates: [{ certification: 'G' }] }] } })]);
  await user('tv-abroad', 'GB:12');
  const abroadTv = await tvFor('tv-abroad');
  const mixed = (await post('/api/v1/movie-night/sessions', parentTv, { candidateWorkIds: [gentle.id, abroad.id] })).json() as { id: string };
  const shown = await get('/api/v1/movie-night/sessions', abroadTv);
  assert.deepEqual([shown.body.includes(mixed.id), shown.body.includes(gentle.id), shown.body.includes(abroad.id), shown.body.includes(HIDDEN)], [true, true, false, false]);
  // Every other title is left out: the order has chance in it, so with a full library either film may miss the first twenty.
  const others = (await db.query<{ id: string }>(`select id from work where id <> all ($1::uuid[])`, [[gentle.id, abroad.id]])).rows.map((r) => r.id);
  const picked = await post('/api/v1/movie-night/pick', abroadTv, { limit: 20, excludeWorkIds: others });
  assert.deepEqual([picked.statusCode, picked.body.includes(gentle.id), picked.body.includes(HIDDEN)], [200, true, false]);
  assert.ok((await post('/api/v1/movie-night/pick', parentTv, { limit: 20, excludeWorkIds: others })).body.includes(abroad.id), 'someone with no limits is still offered it');
  // What they may see still works end to end.
  assert.equal((await get(`/api/v1/playback/titles/${gentle.id}`, kidTv)).json().title, 'Lounge Gentle Film');
  assert.equal((await get(`/api/v1/playback/titles/${gentle.id}`, teenTv)).json().title, 'Lounge Gentle Film');
  await app.close();
});
