// Per-person playback choices (MUSE-195): stored per account with per-device overrides, checked on the way in,
// returned by the Playback API and honoured by the playback decision.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { cleanPreferences, DEFAULT_PREFERENCES, pickTracks } from '../src/playback-preferences.ts';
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
  const pick = (p: object) => pickTracks(streams, { ...DEFAULT_PREFERENCES, ...p });
  assert.deepEqual(pick({}), { audioStreamIndex: null, subtitleStreamIndex: 3 }, 'by default: the file’s own audio, forced subtitles in its language');
  assert.deepEqual(pick({ audioLanguage: 'fr' }), { audioStreamIndex: 2, subtitleStreamIndex: null }, '"fr" matches "fra"; no forced French subtitles exist');
  assert.deepEqual(pick({ audioLanguage: 'de' }), { audioStreamIndex: null, subtitleStreamIndex: 3 }, 'a language the file lacks selects nothing');
  assert.deepEqual(pick({ subtitleMode: 'off' }), { audioStreamIndex: null, subtitleStreamIndex: null });
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'en' }), { audioStreamIndex: null, subtitleStreamIndex: 5 }, 'full subtitles, not the forced or hearing-impaired ones');
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'fr' }), { audioStreamIndex: null, subtitleStreamIndex: 6 });
  assert.deepEqual(pick({ subtitleMode: 'always', subtitleLanguage: 'ja' }), { audioStreamIndex: null, subtitleStreamIndex: null });
  assert.deepEqual(pick({ subtitleMode: 'always' }), { audioStreamIndex: null, subtitleStreamIndex: 5 }, 'no language chosen: the first full track');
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
    return r.json() as { decision: string; quality: { maxKbps: number | null; over: boolean }; selected: { audioStreamIndex: number | null; subtitleStreamIndex: number | null }; preferences: { audioLanguage: string | null } };
  };
  const bobs = await decide(bob);
  assert.deepEqual([bobs.decision, bobs.selected, bobs.quality, bobs.preferences.audioLanguage], ['direct play', { audioStreamIndex: null, subtitleStreamIndex: null }, { maxKbps: null, over: false }, null], 'no choices: the file as it is');
  const anns = await decide(ann);
  assert.deepEqual(anns.selected, { audioStreamIndex: 2, subtitleStreamIndex: 3 }, 'her French audio and full subtitles');
  assert.equal(anns.preferences.audioLanguage, 'fr', 'the choices come back to every client');
  assert.deepEqual([anns.decision, anns.quality], ['direct play', { maxKbps: 4000, over: true }], 'over the quality she chose for home: said so, and still playable');
  assert.equal((await decide(ann, { audioStreamIndex: 1 })).selected.audioStreamIndex, 1, 'a track asked for outright wins over the preference');
  assert.equal((await call('POST', '/api/playback/decision', ann, { fileId, profile: { ...profile, audioTrackSwitching: false } })).json().selected.audioStreamIndex, null, 'a client that cannot switch tracks is not made to convert for a preference');
  await call('PATCH', `${P}?device=projector`, ann, { homeQualityKbps: 40000 });
  assert.deepEqual((await decide(ann, { deviceId: 'projector' })).quality, { maxKbps: 40000, over: false }, 'that device has its own quality');
  assert.equal((await decide(ann)).quality.over, true);

  await app.close();
});
