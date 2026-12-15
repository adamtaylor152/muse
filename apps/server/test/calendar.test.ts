import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('calendar')); });
after(async () => { if (url) await drop(); });

test('the ICS feed works with a personal key in the URL and nothing else', { skip }, async () => {
  const app = buildApp({ db });
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'owner', password: 'correct horse' } });
  const cookie = String(setup.headers['set-cookie']).split(';')[0]!;
  const { apiKey } = (await app.inject({ method: 'POST', url: '/api/me/api-key', headers: { cookie } })).json();

  const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ('series', 'Night Harbor', now()) returning id`);
  await db.query(`insert into unit (work_id, kind, title, air_date, numbering, monitored) values ($1, 'episode', 'Low Water', current_date + 1, '{"aired":{"season":2,"episode":6}}', false)`, [w.id]);

  assert.equal((await app.inject({ url: '/api/calendar.ics' })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/calendar.ics?key=wrong' })).statusCode, 401);
  assert.equal((await app.inject({ url: `/api/calendar?key=${apiKey}` })).statusCode, 401, 'URL keys only open the ICS feed');
  const ics = await app.inject({ url: `/api/calendar.ics?key=${apiKey}` });
  assert.equal(ics.statusCode, 200);
  assert.match(ics.headers['content-type'] as string, /text\/calendar/);
  // "Tomorrow" by the database's clock, which may already be a day ahead of this machine's.
  const { rows: [{ day }] } = await db.query(`select to_char(current_date + 1, 'YYYYMMDD') as day`);
  assert.match(ics.body, new RegExp(`DTSTART;VALUE=DATE:${day}\\r\\nSUMMARY:Night Harbor S02E06 - Low Water`));
  assert.doesNotMatch((await app.inject({ url: `/api/calendar.ics?key=${apiKey}&type=movie` })).body, /Night Harbor/, 'filtered to movies');
  assert.doesNotMatch((await app.inject({ url: `/api/calendar.ics?key=${apiKey}&monitored=true` })).body, /Night Harbor/, 'the episode isn’t monitored');
  assert.match((await app.inject({ url: `/api/calendar.ics?key=${apiKey}&type=tv` })).body, /Night Harbor/);
  await app.close();
});

test('the calendar says what is downloaded, downloading or still to come', { skip }, async () => {
  const app = buildApp({ db });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'correct horse' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { rows: [w] } = await db.query(`insert into work (kind, title, added_at) values ('series', 'Tidewater', now()) returning id`);
  const { rows: units } = await db.query<{ id: string }>(
    `insert into unit (work_id, kind, title, air_date, numbering, monitored) values
       ($1, 'episode', 'One', current_date - 40, '{"aired":{"season":1,"episode":1}}', true),
       ($1, 'episode', 'Two', current_date - 33, '{"aired":{"season":1,"episode":2}}', true),
       ($1, 'episode', 'Three', current_date + 2, '{"aired":{"season":1,"episode":3}}', true) returning id`, [w.id]);
  await db.query(`insert into file (work_id, unit_ids, path, size, imported_at) values ($1, $2, '/tv/Tidewater/S01E01.mkv', 1, now() - interval '39 days')`, [w.id, [units[0]!.id]]);
  await db.query(`insert into grab (work_id, unit_ids, release, status) values ($1, $2, '{"title": "Tidewater.S01E02"}', 'downloading')`, [w.id, [units[1]!.id]]);

  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const rows = (await app.inject({ url: `/api/calendar?from=${day(-45)}&to=${day(5)}`, headers: { cookie } })).json() as { title: string; hasFile: boolean; downloadedAt: string | null; downloading: boolean }[];
  const by = Object.fromEntries(rows.filter((r) => r.title).map((r) => [r.title, r]));
  assert.ok(by.One!.hasFile && by.One!.downloadedAt, 'a past episode with its file, and when it came in');
  assert.ok(!by.Two!.hasFile && by.Two!.downloading, 'a past episode on its way');
  assert.ok(!by.Three!.hasFile && !by.Three!.downloading && !by.Three!.downloadedAt, 'still to come');
  await app.close();
});

test('calendar tolerates empty release_date strings in source_record and empty query params', { skip }, async () => {
  const app = buildApp({ db });
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'owner', password: 'correct horse' } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const { rows: [m] } = await db.query<{ id: string }>(`insert into work (kind, title, added_at, monitored) values ('movie', 'Undated Movie', now(), true) returning id`);
  await db.query(`insert into external_id (provider, namespace, value, work_id, status) values ('tmdb', 'movie', '999999', $1, 'current')`, [m!.id]);
  await db.query(`insert into source_record (provider, namespace, value, payload) values ('tmdb', 'movie', '999999', '{"title":"Undated Movie","release_date":""}') on conflict (provider, namespace, value) do update set payload = excluded.payload`);

  const res = await app.inject({ url: '/api/calendar?from=&to=', headers: { cookie } });
  assert.equal(res.statusCode, 200, 'empty release_date and empty from/to do not trigger Postgres date cast error');
  assert.ok(Array.isArray(res.json()));

  const mineRes = await app.inject({ url: '/api/calendar?mine=true&from=&to=', headers: { cookie } });
  assert.equal(mineRes.statusCode, 200, 'mine=true calendar tolerates empty release_date');
  await app.close();
});
