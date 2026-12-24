// Parental controls (MUSE-193): a rating limit in another country's system, tags, unrated titles and set hours,
// each proven on listing, fetching and streaming, for a managed profile under an account.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { cleanParental, isLibraryRestricted, isRatingLimit, overCap, scopeFor } from '../src/access.ts';
import { ratingCapToJellyfinMax } from '../src/plex-sharing.ts';
import { buildApp } from '../src/app.ts';
import { hashPassword, USER_COLS, type User } from '../src/auth.ts';
import { cleanPolicy, inSchedule } from '../src/playback-policy.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('parental')); });
after(async () => { if (url) await drop(); });

test('limits and settings are checked before they are stored', () => {
  assert.ok(isRatingLimit('PG-13') && isRatingLimit('GB:12') && isRatingLimit('DE:16'));
  assert.ok(!isRatingLimit('GB:13') && !isRatingLimit('XX:12') && !isRatingLimit('12') && !isRatingLimit(''));
  // A limit in another country's system is compared with US ratings by the age each stands for.
  assert.equal(overCap('R', 'GB:12'), true);
  assert.equal(overCap('PG', 'GB:12'), false);
  assert.equal(overCap('PG-13', 'GB:12'), true, '13 is above 12');
  assert.equal(overCap('GB:15', 'PG-13'), true, 'a profile limit looser than its account’s');
  assert.equal(overCap('GB:12', 'PG-13'), false);
  assert.equal(overCap('R', 'PG-13'), true, 'US limits behave as before');
  assert.equal(overCap('TV-PG', 'PG-13'), false);
  assert.equal(overCap('TV-14', 'PG-13'), true);

  assert.deepEqual(cleanParental({ allowUnrated: true, blockedTags: [' Scary ', 'scary', 'Gore'], allowedTags: [] }), { allowUnrated: true, blockedTags: ['scary', 'gore'], allowedTags: null });
  assert.deepEqual(cleanParental({ allowUnrated: false }), { allowUnrated: null }, 'off is stored as nothing');
  for (const bad of [{ blockedTags: 'scary' }, { blockedTags: [1] }, { blockedTags: [''] }, { allowUnrated: 'yes' }, { other: 1 }, []]) assert.equal(typeof cleanParental(bad), 'string');

  assert.deepEqual(cleanPolicy({ schedule: [{ days: [5, 1, 1], from: '07:00', to: '20:30' }] }), { schedule: [{ days: [1, 5], from: '07:00', to: '20:30' }] });
  assert.deepEqual(cleanPolicy({ schedule: [] }), { schedule: null });
  for (const bad of [[{ days: [], from: '07:00', to: '20:00' }], [{ days: [7], from: '07:00', to: '20:00' }], [{ days: [1], from: '20:00', to: '20:00' }], [{ days: [1], from: '24:00', to: '07:00' }],
    [{ days: [1], from: '7:00', to: '20:00' }], [{ days: [1], from: '07:00', to: '24:30' }], [{ days: [1], from: '07:00', to: '20:00', extra: 1 }], 'always']) {
    assert.equal(typeof cleanPolicy({ schedule: bad }), 'string', JSON.stringify(bad));
  }
  const monday8pm = new Date(2026, 0, 5, 20, 0); // a Monday
  assert.equal(inSchedule([{ days: [1], from: '07:00', to: '20:00' }], monday8pm), false, 'the end is not included');
  // Hours that run past midnight belong to the day they start on: Monday 21:00 to 07:00 covers Tuesday's small hours.
  const late = [{ days: [1], from: '21:00', to: '07:00' }];
  assert.equal(typeof cleanPolicy({ schedule: late }), 'object');
  const at = (day: number, h: number, m = 0) => inSchedule(late, new Date(2026, 0, 4 + day, h, m)); // 4 January 2026 is a Sunday
  assert.deepEqual([at(1, 20, 59), at(1, 21), at(1, 23, 59), at(2, 0), at(2, 6, 59), at(2, 7), at(1, 6), at(2, 21)], [false, true, true, true, true, false, false, false]);
  // Saturday night runs into Sunday morning, and an end of 00:00 is midnight.
  const weekend = [{ days: [6], from: '22:00', to: '02:00' }];
  assert.deepEqual([inSchedule(weekend, new Date(2026, 0, 4, 1, 59)), inSchedule(weekend, new Date(2026, 0, 4, 2, 0)), inSchedule(weekend, new Date(2026, 0, 5, 1, 0))], [true, false, false]);
  const tillMidnight = [{ days: [0], from: '21:00', to: '00:00' }];
  assert.deepEqual([inSchedule(tillMidnight, new Date(2026, 0, 4, 23, 59)), inSchedule(tillMidnight, new Date(2026, 0, 5, 0, 0))], [true, false]);
  assert.equal(inSchedule([{ days: [1], from: '07:00', to: '20:01' }], monday8pm), true);
  assert.equal(inSchedule([{ days: [2], from: '00:00', to: '24:00' }], monday8pm), false);

  // A profile under an account: blocked tags add up, unrated titles need the account's say when it has a limit.
  const kid = { roles: [], ratingCap: 'PG', libraryIds: null, parental: { allowUnrated: true, blockedTags: ['scary'] } };
  assert.equal(scopeFor({ ...kid, accountParental: { cap: 'PG-13', blockedTags: ['gore'] } })!.unrated, undefined);
  assert.deepEqual(scopeFor({ ...kid, accountParental: { cap: 'PG-13', blockedTags: ['gore'] } })!.blockedTags, ['scary', 'gore']);
  assert.equal(scopeFor({ ...kid, accountParental: { cap: null } })!.unrated, true);
  assert.equal(scopeFor({ ...kid, accountParental: null })!.unrated, true);
  assert.equal(scopeFor({ roles: ['admin'], ratingCap: 'PG', libraryIds: null, parental: { blockedTags: ['scary'] } }), null, 'admins see everything');
  assert.equal(overCap('R', 'SE:BTL'), true, 'a limit compares the same whatever its case');
  assert.equal(overCap('AU:MA 15+', 'AU:M'), true, 'a restricted rating ranks above the advisory one for the same age');
  assert.equal(isLibraryRestricted({ roles: [], ratingCap: null, libraryIds: null, parental: { blockedTags: ['scary'] } }), true, 'tags hold a person to the routes known to apply them');
  assert.equal(isLibraryRestricted({ roles: [], ratingCap: 'GB:12', libraryIds: null, parental: {} }), false);
  assert.equal(ratingCapToJellyfinMax('GB:12'), ratingCapToJellyfinMax('PG'), 'a country limit reaches Jellyfin as the US rating for that age');
  assert.equal(ratingCapToJellyfinMax('GB:18'), ratingCapToJellyfinMax('NC-17'));
});

test('a child profile is held to another country’s ratings, to tags and to set hours, on every route', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  const user = async (name: string, roles: string) =>
    (await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, $3) returning id`, [name, pw, roles])).rows[0].id as string;
  await user('admin', '{admin}');
  const mumId = await user('mum', '{request}');

  const libraryId = (await db.query(`insert into library (name, kind) values ('Films', 'movie') returning id`)).rows[0].id as string;
  const folderId = (await db.query(`insert into root_folder (path, kind, library_id) values ('/films', 'movie', $1) returning id`, [libraryId])).rows[0].id as string;
  let n = 0;
  /** A film with a TMDB record carrying the given ratings by country (none = unrated). */
  const film = async (title: string, ratings: Record<string, string>, tags: string[] = []) => {
    const id = (await db.query(`insert into work (kind, title, root_folder_id, added_at, tags) values ('movie', $1, $2, now(), $3) returning id`, [title, folderId, tags])).rows[0].id as string;
    const fileId = (await db.query(`insert into file (work_id, path, size) values ($1, $2, 1) returning id`, [id, `/films/${title}.mkv`])).rows[0].id as string;
    const tmdb = String(9000 + ++n);
    await db.query(`insert into external_id (provider, namespace, value, work_id) values ('tmdb', 'movie', $1, $2)`, [tmdb, id]);
    await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', $1, $2)`, [tmdb, JSON.stringify({
      release_dates: { results: Object.entries(ratings).map(([country, certification]) => ({ iso_3166_1: country, release_dates: [{ certification }] })) },
    })]);
    return { id, fileId, title };
  };
  const family = await film('Family Film', { GB: 'U', US: 'G' });
  const teen = await film('Teen Film', { GB: '15', US: 'PG-13' });
  const lenientAbroad = await film('Stricter At Home', { GB: '15', US: 'PG' }); // the profile's own country decides
  const usOnlyOk = await film('US Only Mild', { US: 'PG' });
  const usOnlyOver = await film('US Only Strong', { US: 'R' });
  const unrated = await film('No Rating', {});
  const scary = await film('Scary But Mild', { GB: 'PG', US: 'PG' }, ['Scary']);

  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const call = (method: 'GET' | 'POST' | 'PATCH', u: string, headers: { cookie: string }, payload?: object) => app.inject({ method, url: u, headers, payload });
  const admin = await as('admin');
  let mum = await as('mum');

  // ----- the account holder makes a child profile limited to the UK's 12 -----
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'GB:13' })).statusCode, 400, 'not a UK rating');
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'GB:12', parental: { nonsense: true } })).statusCode, 400);
  assert.equal((await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'GB:12', schedule: [{ days: [9], from: '07:00', to: '20:00' }] })).statusCode, 400);
  const kidId = (await call('POST', '/api/profiles', mum, { name: 'Kid', ratingCap: 'GB:12' })).json().id as string;
  const kid = { cookie: String((await call('POST', `/api/profiles/${kidId}/switch`, mum)).headers['set-cookie']).split(';')[0]! };
  assert.equal((await call('GET', '/api/me', kid)).json().ratingCap, 'GB:12');
  mum = await as('mum'); // switching moved that session to the profile
  const systems = (await call('GET', '/api/ratings', kid)).json() as { us: string[]; systems: { country: string; ratings: string[] }[] };
  assert.ok(systems.us.includes('PG-13') && systems.systems.find((s) => s.country === 'GB')!.ratings.includes('12'));
  // What a holder limited to PG-13 may give a profile: nothing looser, in any country's system; a limit Muse does not know filters nothing.
  const within = (await call('GET', '/api/ratings?within=PG-13', kid)).json() as typeof systems;
  assert.deepEqual([within.us.includes('PG-13'), within.us.includes('R'), within.us.includes('TV-MA')], [true, false, false]);
  const gb = within.systems.find((s) => s.country === 'GB')!.ratings;
  assert.deepEqual([gb.includes('12'), gb.includes('15'), gb.includes('18')], [true, false, false]);
  assert.deepEqual((await call('GET', '/api/ratings?within=nonsense', kid)).json(), systems);

  const seen = async (who: { cookie: string }) => {
    const r = await call('GET', '/api/library', who);
    assert.equal(r.statusCode, 200, r.body);
    return (r.json() as { title: string }[]).map((t) => t.title).sort();
  };
  const hidden = async (who: { cookie: string }, t: { id: string; fileId: string; title: string }, why: string) => {
    for (const u of [`/api/works/${t.id}`, `/api/works/${t.id}/streams`, `/api/video/play/${t.id}`, `/api/video/files/${t.fileId}/stream`, `/api/files/${t.fileId}/streams`]) {
      assert.equal((await call('GET', u, who)).statusCode, 404, `${why}: ${t.title} ${u}`);
    }
    assert.equal((await call('POST', `/api/video/files/${t.fileId}/stream-url`, who)).statusCode, 404, why);
    assert.equal((await call('POST', '/api/playback/sessions', who, { fileId: t.fileId })).statusCode, 404, why);
    assert.deepEqual((await call('GET', `/api/library/search?q=${encodeURIComponent(t.title)}`, who)).json(), [], why);
  };
  const shown = async (who: { cookie: string }, t: { id: string; fileId: string }) => {
    assert.equal((await call('GET', `/api/works/${t.id}`, who)).statusCode, 200);
    assert.deepEqual((await call('GET', `/api/video/files/${t.fileId}/stream`, who)).json(), { error: 'The file is missing on disk' }, 'allowed: it gets as far as the disk');
  };

  // ----- a rating limit in a non-US system -----
  assert.deepEqual(await seen(kid), ['Family Film', 'Scary But Mild', 'US Only Mild']);
  for (const t of [teen, lenientAbroad, usOnlyOver, unrated]) await hidden(kid, t, 'over GB:12, or not rated');
  for (const t of [family, usOnlyOk, scary]) await shown(kid, t);
  assert.equal((await seen(mum)).length, 7, 'the account itself is not limited');

  // ----- titles with no rating: hidden until the account holder lets them through -----
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, kid, { parental: { allowUnrated: true } })).statusCode, 403, 'a profile cannot change its own limits');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { allowUnrated: true } })).statusCode, 200);
  assert.deepEqual(await seen(kid), ['Family Film', 'No Rating', 'Scary But Mild', 'US Only Mild']);
  await shown(kid, unrated);
  await hidden(kid, teen, 'unrated titles showing does not let rated ones through');

  // ----- a blocked tag (compared without case) -----
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: ['scary'] } })).statusCode, 200);
  assert.deepEqual(await seen(kid), ['Family Film', 'No Rating', 'US Only Mild']);
  await hidden(kid, scary, 'carries a blocked tag');
  assert.deepEqual((await call('GET', '/api/profiles', mum)).json().find((p: { id: string }) => p.id === kidId).parental, { allowUnrated: true, blockedTags: ['scary'] }, 'one setting changes without the others');

  // ----- only titles with an allowed tag -----
  await db.query(`update work set tags = '{Kids}' where id = $1`, [family.id]);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { allowedTags: ['kids'] } })).statusCode, 200);
  assert.deepEqual(await seen(kid), ['Family Film']);
  await hidden(kid, usOnlyOk, 'has no allowed tag');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { allowedTags: null, blockedTags: null, allowUnrated: null } })).statusCode, 200);
  assert.deepEqual(await seen(kid), ['Family Film', 'Scary But Mild', 'US Only Mild'], 'removing the settings restores the rating limit alone');

  // ----- the account's own settings bind its profiles too (set by an admin) -----
  assert.equal((await call('PATCH', `/api/users/${mumId}`, mum, { parental: { blockedTags: ['scary'] } })).statusCode, 403, 'only an admin sets them on an account');
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { parental: { blockedTags: 'scary' } })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { ratingCap: 'ZZ:1' })).statusCode, 400, 'an unknown limit would limit nothing');
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { parental: { blockedTags: ['Scary'] } })).statusCode, 200);
  assert.deepEqual(await seen(kid), ['Family Film', 'US Only Mild']);
  assert.equal((await seen(mum)).includes('Scary But Mild'), false);
  await hidden(mum, scary, 'blocked on the account');
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { parental: { blockedTags: null } })).statusCode, 200);

  // ----- with tags set, only routes known to apply them answer; "only titles tagged" closes music -----
  assert.equal((await call('GET', '/api/discover/for-you', kid)).statusCode, 200, 'no tags: the wider routes answer, by rating');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: ['scary'] } })).statusCode, 200);
  assert.equal((await call('GET', '/api/discover/for-you', kid)).statusCode, 403);
  assert.equal((await call('GET', '/api/requests', kid)).statusCode, 403);
  assert.notEqual((await call('GET', '/api/music/albums', kid)).statusCode, 403, 'a blocked tag does not close music');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: null, allowedTags: ['kids'] } })).statusCode, 200);
  assert.equal((await call('GET', '/api/music/albums', kid)).statusCode, 403);
  // Allowed tags on the account and on the profile with nothing in common: an empty library, not an error.
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { parental: { allowedTags: ['grown-ups'] } })).statusCode, 200);
  assert.deepEqual(await seen(kid), []);
  await hidden(kid, family, 'nothing is allowed');
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { parental: { allowedTags: null } })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { allowedTags: null } })).statusCode, 200);

  // ----- the newsletter goes by the same check -----
  const { buildNewsletterPayload, getNewsletterConfig } = await import('../src/newsletter.ts');
  await db.query(`update file set imported_at = now()`);
  const kidUser = (await db.query(`select ${USER_COLS} from app_user where id = $1`, [kidId])).rows[0] as User;
  const news = JSON.stringify(await buildNewsletterPayload(db, { ...(await getNewsletterConfig(db)), respectRatingCaps: true }, { scope: scopeFor(kidUser) }));
  assert.ok(news.includes('Family Film') && !news.includes('Stricter At Home') && !news.includes('Teen Film') && !news.includes('No Rating'), 'judged by the UK rating');
  await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: ['kids'] } });
  const tagged = (await db.query(`select ${USER_COLS} from app_user where id = $1`, [kidId])).rows[0] as User;
  assert.ok(!JSON.stringify(await buildNewsletterPayload(db, { ...(await getNewsletterConfig(db)), respectRatingCaps: false }, { scope: scopeFor(tagged) })).includes('Family Film'), 'tags apply even when rating limits are switched off for the newsletter');
  await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: null } });

  // ----- a profile never sees more than its account, even when their limits are in different systems -----
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { ratingCap: 'PG-13' })).statusCode, 200);
  assert.equal((await db.query(`select rating_cap from app_user where id = $1`, [kidId])).rows[0].rating_cap, 'GB:12', 'UK 12 is not looser than PG-13 by age, so it stays');
  assert.equal((await seen(kid)).includes('Stricter At Home'), false);
  await db.query(`update source_record set payload = $1 where value = (select value from external_id where work_id = $2)`,
    [JSON.stringify({ release_dates: { results: [{ iso_3166_1: 'GB', release_dates: [{ certification: '12A' }] }, { iso_3166_1: 'US', release_dates: [{ certification: 'R' }] }] } }), teen.id]);
  await hidden(kid, teen, 'UK 12A is within the profile’s limit, but US R is over the account’s');
  assert.equal((await call('PATCH', `/api/users/${kidId}`, admin, { ratingCap: null })).statusCode, 400, 'nor may an admin leave a profile looser than its account');
  assert.equal((await call('PATCH', `/api/users/${kidId}`, admin, { ratingCap: 'GB:15' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/users/${kidId}`, admin, { ratingCap: '' })).statusCode, 400);
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { ratingCap: null })).statusCode, 200);

  // ----- a profile is not shown the limits set on it -----
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: ['scary'] } })).statusCode, 200);
  assert.equal(JSON.stringify((await call('GET', '/api/profiles', kid)).json()).includes('scary'), false);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { parental: { blockedTags: null } })).statusCode, 200);

  // ----- set hours: outside them nothing starts, by any play route -----
  const now = new Date();
  const [closed, wide] = [now.getHours() < 12 ? { from: '18:00', to: '19:00' } : { from: '03:00', to: '04:00' }, { from: '00:00', to: '24:00' }];
  const everyDay = [0, 1, 2, 3, 4, 5, 6];
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { schedule: [{ days: everyDay, ...closed }] })).statusCode, 200);
  const refused = async (who: { cookie: string }) => {
    for (const r of [await call('GET', `/api/video/files/${family.fileId}/stream`, who), await call('POST', `/api/video/files/${family.fileId}/stream-url`, who),
      await call('POST', '/api/playback/sessions', who, { fileId: family.fileId })]) {
      assert.equal(r.statusCode, 403, r.body);
      assert.match(r.json().error, /at this time of day/);
    }
  };
  await refused(kid);
  assert.equal((await call('GET', `/api/works/${family.id}`, kid)).statusCode, 200, 'browsing is not playing');
  await shown(mum, family);
  assert.equal((await call('GET', '/api/me', kid)).json().playback.schedules.length, 1, 'clients can show the hours');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { schedule: [{ days: everyDay, ...wide }] })).statusCode, 200);
  await shown(kid, family);
  // Something started inside the hours ends when they do: the next report is refused with why, and the session is over.
  const playing = (await call('POST', '/api/playback/sessions', kid, { fileId: family.fileId })).json() as { id: string };
  assert.equal((await call('POST', `/api/playback/sessions/${playing.id}/progress`, kid, { positionMs: 1000 })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { schedule: [{ days: everyDay, ...closed }] })).statusCode, 200);
  for (const path of ['progress', 'heartbeat', 'pause']) {
    const late = await call('POST', `/api/playback/sessions/${playing.id}/${path}`, kid, path === 'progress' ? { positionMs: 2000 } : path === 'pause' ? {} : undefined);
    assert.deepEqual([late.statusCode, late.json().code], [409, 'session-ended'], late.body);
    assert.match(late.json().error, /at this time of day/);
    assert.equal(late.json().session.positionMs, 2000, 'where they got to is kept');
  }
  assert.equal((await call('POST', `/api/playback/sessions/${playing.id}/stop`, kid, {})).statusCode, 200, 'stopping is never refused');
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { schedule: [{ days: everyDay, ...wide }] })).statusCode, 200);
  // The account's hours bind the profile as well.
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { playback: { schedule: [{ days: everyDay, ...closed }] } })).statusCode, 200);
  await refused(kid);
  await refused(mum);
  assert.equal((await call('PATCH', `/api/users/${mumId}`, admin, { playback: { schedule: null } })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/profiles/${kidId}`, mum, { schedule: null })).statusCode, 200);
  await shown(kid, family);

  await app.close();
});

test('upgrading changes nothing for accounts that already have a rating limit', { skip }, async () => {
  const { rows } = await db.query(`select parental, playback from app_user`);
  assert.ok(rows.every((r) => !('schedule' in r.playback) || r.playback.schedule), 'no stray schedule');
  const id = (await db.query(`insert into app_user (username, roles, rating_cap) values ('before-upgrade', '{request}', 'PG-13') returning id, parental`)).rows[0];
  assert.deepEqual(id.parental, {}, 'the default is no extra settings');
  assert.deepEqual(scopeFor({ roles: ['request'], ratingCap: 'PG-13', libraryIds: null, parental: {} }),
    { ratings: ['G', 'PG', 'PG-13', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG'], libraries: null }, 'the same scope as before: US ratings, unrated hidden');
});
