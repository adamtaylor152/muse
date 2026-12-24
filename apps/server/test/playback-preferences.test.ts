// Per-person playback choices (MUSE-195): stored per account with per-device overrides, checked on the way in,
// returned by the Playback API and honoured by the playback decision.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { cleanPreferences, DEFAULT_PREFERENCES, pickAudio, pickSubtitle } from '../src/playback-preferences.ts';
import type { FileStream } from '../src/streams.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('playback_preferences')); });
after(async () => { if (url) await drop(); });

const stream = (idx: number, kind: FileStream['kind'], language: string | null, more: Partial<FileStream> = {}) =>
  ({ idx, kind, language, isDefault: false, isForced: false, isHearingImpaired: false, ...more }) as FileStream;

test('choices are checked strictly and select tracks the file really has', () => {
  assert.equal(typeof cleanPreferences({ subtitleMode: 'sometimes' }), 'string');
  assert.equal(typeof cleanPreferences({ audioLanguage: 'English' }), 'string');
  assert.equal(typeof cleanPreferences({ skipForwardSeconds: 2 }), 'string');
  assert.equal(typeof cleanPreferences({ homeQualityKbps: '8000' }), 'string', 'nothing is converted');
  assert.equal(typeof cleanPreferences({ constructor: 1 }), 'string');
  assert.equal(typeof cleanPreferences({ volume: 11 }), 'string', 'an unknown choice is refused, not dropped');
  assert.equal(typeof cleanPreferences([]), 'string');
  assert.deepEqual(cleanPreferences({ audioLanguage: 'fra', subtitleMode: null }), { audioLanguage: 'fra', subtitleMode: null });

  const streams = [
    stream(0, 'video', null), stream(1, 'audio', 'eng', { isDefault: true }), stream(2, 'audio', 'fra'),
    stream(3, 'subtitle', 'eng', { isForced: true }), stream(4, 'subtitle', 'eng', { isHearingImpaired: true }), stream(5, 'subtitle', 'eng'), stream(6, 'subtitle', 'fre'),
  ];
  // The audio that plays: the one asked for, else the preferred language, else the file's default (track 1).
  const pick = (p: object, playing?: number) => {
    const prefs = { ...DEFAULT_PREFERENCES, ...p };
    const audio = pickAudio(streams, prefs);
    return [audio, pickSubtitle(streams, prefs, playing ?? audio ?? 1)];
  };
  assert.deepEqual(pick({}), [null, 3], 'by default: the file’s own audio, forced subtitles in its language');
  assert.deepEqual(pick({ audioLanguage: 'fr' }), [2, null], '"fr" matches "fra"; no forced French subtitles exist');
  assert.deepEqual(pick({ audioLanguage: 'fr' }, 1), [2, 3], 'forced subtitles follow the audio that plays, not the one preferred');
  assert.deepEqual(pick({ audioLanguage: 'de' }), [null, 3], 'a language the file lacks selects nothing');
  assert.deepEqual(pick({ subtitleMode: 'off' }), [null, null]);
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'en' }), [null, 5], 'full subtitles, not the forced or hearing-impaired ones');
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'fr' }), [null, 6]);
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'ja' }), [null, null]);
  assert.deepEqual(pick({ subtitleMode: 'always' }), [null, 5], 'no language chosen: the first full track');

  assert.equal(typeof cleanPreferences({ audioLanguage: 'und' }), 'string', '"unknown" is not a language to prefer');
  const more = [stream(1, 'audio', null), stream(2, 'audio', 'rum'), stream(3, 'subtitle', 'eng', { isForced: true }), stream(4, 'subtitle', 'rum', { isText: false }), stream(5, 'subtitle', 'rum', { isText: true })];
  const ro = { ...DEFAULT_PREFERENCES, audioLanguage: 'ro', subtitleMode: 'always' as const };
  assert.equal(pickAudio(more, ro), 2, '"ro" matches "rum"');
  assert.equal(pickSubtitle(more, ro, 2), 5, 'a text track before a picture one');
  assert.equal(pickSubtitle(more.slice(0, 4), { ...ro, subtitleBurnIn: 'never' }, 2), null, 'a picture track is not chosen when burning in is off');
  assert.equal(pickSubtitle(more.slice(0, 4), ro, 2), 4);
  assert.equal(pickSubtitle(more, DEFAULT_PREFERENCES, 1), null, 'audio in an unknown language: no forced track is guessed');
});

test('each person keeps their own choices, a device can override them, and the playback decision honours them', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  for (const name of ['ann', 'bob']) await db.query(`insert into app_user (username, password_hash, roles) values ($1, $2, '{request}')`, [name, pw]);
  const as = async (who: string) => ({ cookie: String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: who, password: 'a password' } })).headers['set-cookie']).split(';')[0]! });
  const [ann, bob] = [await as('ann'), await as('bob')];
  const P = '/api/me/playback-preferences';
  const call = (method: 'GET' | 'PATCH' | 'POST', u: string, headers: { cookie: string } | undefined, payload?: object) => app.inject({ method, url: u, headers, payload });

  assert.equal((await call('GET', P, undefined)).statusCode, 401);
  assert.deepEqual((await call('GET', P, ann)).json(), { preferences: DEFAULT_PREFERENCES, account: {}, device: null, defaults: DEFAULT_PREFERENCES });

  // ----- the account's choices -----
  assert.equal((await call('PATCH', P, ann, { subtitleMode: 'loud' })).statusCode, 400);
  assert.equal((await call('PATCH', P, ann, { audioLanguage: 'fr', nope: true })).statusCode, 400);
  assert.deepEqual((await call('GET', P, ann)).json().account, {}, 'a refused change stores nothing');
  const saved = (await call('PATCH', P, ann, { audioLanguage: 'fr', subtitleMode: 'always', homeQualityKbps: 4000, autoPlayNext: false })).json();
  assert.deepEqual(saved.account, { audioLanguage: 'fr', subtitleMode: 'always', homeQualityKbps: 4000, autoPlayNext: false });
  assert.equal(saved.preferences.skipIntro, 'ask', 'everything else keeps its default');
  assert.deepEqual((await call('GET', P, bob)).json().account, {}, 'they are hers alone');

  // ----- a device overrides some of them, and only there -----
  assert.equal((await call('PATCH', `${P}?device=${encodeURIComponent('bad\u0001id')}`, ann, { autoPlayNext: true })).statusCode, 400);
  const tv = (await call('PATCH', `${P}?device=living-room-tv`, ann, { subtitleMode: 'off', homeQualityKbps: null })).json();
  assert.deepEqual(tv.device, { subtitleMode: 'off' });
  assert.deepEqual([tv.preferences.subtitleMode, tv.preferences.audioLanguage, tv.preferences.homeQualityKbps], ['off', 'fr', 4000]);
  assert.equal((await call('GET', `${P}?device=phone`, ann)).json().preferences.subtitleMode, 'always', 'another device follows the account');
  assert.equal((await call('GET', P, ann)).json().preferences.subtitleMode, 'always');
  // null removes a choice; a device with nothing left is forgotten.
  assert.deepEqual((await call('PATCH', `${P}?device=living-room-tv`, ann, { subtitleMode: null })).json().device, {});
  assert.equal((await db.query(`select 1 from playback_preference where device <> ''`)).rowCount, 0);
  assert.equal((await call('PATCH', P, ann, { autoPlayNext: null })).json().preferences.autoPlayNext, true, 'back to the default');

  // ----- the playback decision -----
  const workId = (await db.query(`insert into work (kind, title, added_at) values ('movie', 'Deux Langues', now()) returning id`)).rows[0].id as string;
  const fileId = (await db.query(`insert into file (work_id, path, size, duration_ms) values ($1, '/films/deux.mkv', 6000000000, 3600000) returning id`, [workId])).rows[0].id as string; // about 13 Mbps
  const add = (idx: number, kind: string, codec: string, language: string | null, more = '') => db.query(
    `insert into file_stream (file_id, idx, kind, codec, language, is_default, is_forced${more ? ', ' + more.split('=')[0] : ''}) values ($1, $2, $3, $4, $5, $6, false${more ? ', ' + more.split('=')[1] : ''})`,
    [fileId, idx, kind, codec, language, idx === 1]);
  await add(0, 'video', 'h264', null);
  await add(1, 'audio', 'aac', 'eng');
  await add(2, 'audio', 'aac', 'fra');
  await add(3, 'subtitle', 'subrip', 'fra');
  await db.query(`update file set probed_at = now() where id = $1`, [fileId]).catch(() => undefined);
  const profile = { containers: ['mkv', 'mp4'], video: [{ codec: 'h264' }], audio: [{ codec: 'aac' }], audioTrackSwitching: true };
  const decide = async (who: { cookie: string }, extra: object = {}) => {
    const r = await call('POST', '/api/playback/decision', who, { fileId, profile, ...extra });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { decision: string; reasons: { code: string }[]; refusal: string | null; convert: { video: string; audio: string }; quality: { maxKbps: number | null; over: boolean }; selected: { audioStreamIndex: number | null; subtitleStreamIndex: number | null }; preferences: { audioLanguage: string | null } };
  };
  const bobs = await decide(bob);
  assert.deepEqual([bobs.decision, bobs.selected, bobs.quality, bobs.preferences.audioLanguage], ['direct play', { audioStreamIndex: 1, subtitleStreamIndex: null }, { maxKbps: null, over: false }, null], 'no choices: the file as it is');
  const anns = await decide(ann);
  assert.deepEqual(anns.selected, { audioStreamIndex: 2, subtitleStreamIndex: 3 }, 'her French audio and full subtitles');
  assert.equal(anns.preferences.audioLanguage, 'fr', 'the choices come back to every client');
  assert.deepEqual([anns.decision, anns.quality, anns.reasons.map((r: { code: string }) => r.code), anns.refusal, anns.convert.video], ['transcode', { maxKbps: 4000, over: true }, ['quality'], null, 'h264'],
    'over the quality she chose for home: converted to fit, never refused');
  assert.equal((await decide(ann, { audioStreamIndex: 1 })).selected.audioStreamIndex, 1, 'a track asked for outright wins over the preference');
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile: { ...profile, audioTrackSwitching: false } })).json().selected.audioStreamIndex, 1, 'a client that cannot switch tracks is not made to convert for a preference');
  await call('PATCH', `${P}?device=projector`, ann, { homeQualityKbps: 40000 });
  assert.deepEqual((await decide(ann, { deviceId: 'projector' })).quality, { maxKbps: 40000, over: false }, 'that device has its own quality');
  assert.equal((await decide(ann)).quality.over, true);


  // A preferred language never makes a file need converting: German is DTS here, which this client cannot play.
  await add(4, 'audio', 'dts', 'deu');
  await call('PATCH', `${P}?device=den`, ann, { audioLanguage: 'de', subtitleMode: 'forced' });
  const den = await decide(ann, { deviceId: 'den' });
  assert.deepEqual([den.reasons.map((r: { code: string }) => r.code), den.convert.audio, den.selected.audioStreamIndex], [['quality'], 'copy', 1], 'the file’s own audio, as it is (only her quality choice converts the picture)');
  const dts = (await call('POST', '/api/playback/decision', ann, { fileId, deviceId: 'den', profile: { ...profile, audio: [{ codec: 'aac' }, { codec: 'dts' }] } })).json();
  assert.deepEqual([dts.reasons.map((r: { code: string }) => r.code), dts.selected.audioStreamIndex], [['quality'], 4], 'a client that plays DTS gets the German');
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile, audioStreamIndex: 99 })).statusCode, 400, 'an unknown track is still refused');
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile, deviceId: 'bad\u0001id' })).statusCode, 400);

  // ----- what was picked in a player for one title stands for that title, over the general choices -----
  const pick = (who: { cookie: string } | undefined, id: string, payload: object) => app.inject({ method: 'PUT', url: `/api/works/${id}/playback-choice`, headers: who, payload });
  assert.equal((await pick(undefined, workId, { audioLanguage: 'fra' })).statusCode, 401);
  assert.equal((await pick(bob, workId, { audioLanguage: 'French' })).statusCode, 400);
  assert.equal((await pick(bob, crypto.randomUUID(), { audioLanguage: 'fra' })).statusCode, 404);
  assert.deepEqual((await pick(bob, workId, { audioLanguage: 'fra', subtitleLanguage: 'fr' })).json(), { choice: { audioLanguage: 'fra', subtitleLanguage: 'fr' } });
  const again = await decide(bob) as unknown as { selected: object; remembered: object; preferences: { audioLanguage: string | null } };
  assert.deepEqual([again.selected, again.remembered, again.preferences.audioLanguage], [{ audioStreamIndex: 2, subtitleStreamIndex: 3 }, { audioLanguage: 'fra', subtitleLanguage: 'fr' }, null],
    'bob, who has no general choices, hears and reads French here; his general choices are as they were');
  await pick(ann, workId, { subtitleLanguage: 'off' });
  assert.equal((await decide(ann)).selected.subtitleStreamIndex, null, 'ann, who has subtitles always on, turned them off for this title');
  assert.deepEqual((await pick(ann, workId, { subtitleLanguage: null })).json(), { choice: {} }, 'null forgets it');
  assert.equal((await decide(ann)).selected.subtitleStreamIndex, 3);
  assert.deepEqual((await decide(bob)).selected, { audioStreamIndex: 2, subtitleStreamIndex: 3 }, 'each person’s own');
  await pick(bob, workId, { audioLanguage: null, subtitleLanguage: null });
  // Picking the sound for a title is not picking its subtitles: ann (French sound, subtitles always, in the audio
  // language) picks English sound here and still reads French.
  await pick(ann, workId, { audioLanguage: 'eng' });
  assert.deepEqual((await decide(ann)).selected, { audioStreamIndex: 1, subtitleStreamIndex: 3 });
  // A language picked there that this file does not have falls back to the general choices.
  await pick(ann, workId, { audioLanguage: 'ita', subtitleLanguage: 'ita' });
  assert.deepEqual((await decide(ann)).selected, { audioStreamIndex: 2, subtitleStreamIndex: 3 });
  await pick(ann, workId, { audioLanguage: null, subtitleLanguage: null });
  // A title above someone's rating limit is not there for them, here as everywhere.
  await db.query(`update app_user set rating_cap = 'PG' where username = 'bob'`);
  const { rows: [had] } = await db.query<{ metadata: object }>(`select metadata from work where id = $1`, [workId]);
  await db.query(`update work set metadata = '{"certification":"R"}' where id = $1`, [workId]);
  assert.equal((await pick(bob, workId, { audioLanguage: 'fra' })).statusCode, 404);
  await db.query(`update work set metadata = $2 where id = $1`, [workId, JSON.stringify(had!.metadata)]);
  await db.query(`update app_user set rating_cap = null where username = 'bob'`);

  // Overrides are kept for a limited number of devices, and one person's device is not another's.
  assert.deepEqual((await call('GET', `${P}?device=den`, bob)).json().device, {}, 'the same device name under another person is empty');
  for (let i = 0; i < 48; i++) assert.equal((await call('PATCH', `${P}?device=d${i}`, ann, { autoPlayNext: false })).statusCode, 200);
  assert.equal((await call('PATCH', `${P}?device=one-too-many`, ann, { autoPlayNext: false })).statusCode, 400, 'projector, den and 48 more: full');
  assert.equal((await call('PATCH', `${P}?device=den`, ann, { autoPlayNext: false })).statusCode, 200, 'a device already kept can still change');
  // Even over the limit (requests that raced each other), a kept device can be cleared.
  await db.query(`insert into playback_preference (user_id, device, prefs) select id, 'raced-in', '{"autoPlayNext": false}' from app_user where username = 'ann'`);
  assert.deepEqual((await call('PATCH', `${P}?device=den`, ann, { autoPlayNext: null, audioLanguage: null, subtitleMode: null })).json().device, {});
  assert.equal((await call('PATCH', `${P}?device=one-too-many`, ann, { autoPlayNext: false })).statusCode, 400);
  assert.equal((await call('PATCH', P, ann, [] as unknown as object)).statusCode, 400);

  await app.close();
});
