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
