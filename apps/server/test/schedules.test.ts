import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { startWorker } from '../src/jobs.ts';
import { isDue, mayCarryOn, runOwnSchedules, saveScheduleRule } from '../src/schedules.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('schedules')); });
after(async () => { if (url) await drop(); });

const at = (day: number, h: number, m = 0) => new Date(2026, 4, day, h, m); // the server's own clock, as the rules are

test('a task with its own schedule is due after its hours, or once at its time of day', () => {
  assert.equal(isDue({ off: true }, null, at(10, 3)), false);
  assert.equal(isDue({ every: 6 }, null, at(10, 3)), true);
  assert.equal(isDue({ every: 6 }, at(10, 3), at(10, 8, 59)), false);
  assert.equal(isDue({ every: 6 }, at(10, 3), at(10, 9)), true);

  const night = { at: '02:30' };
  assert.equal(isDue(night, at(9, 2, 30), at(10, 2, 29)), false, 'not yet');
  assert.equal(isDue(night, at(9, 2, 30), at(10, 2, 30)), true);
  assert.equal(isDue(night, at(10, 2, 30), at(10, 2, 31)), false, 'once a day');
  assert.equal(isDue(night, at(9, 2, 30), at(10, 3, 15)), true, 'the server came back within the hour');
  assert.equal(isDue(night, at(9, 2, 30), at(10, 12)), false, 'a missed night is not made up for at noon');
  assert.equal(isDue(night, null, at(10, 12)), false, 'nor is a new rule');
  assert.equal(isDue({ at: '23:50' }, at(9, 23, 50), at(11, 0, 10)), true, 'just after midnight');

  const hours = { at: '23:00', until: '06:00' };
  assert.equal(isDue(hours, at(9, 23), at(11, 5, 30)), true, 'the server came back before the hours were over');
  assert.equal(isDue(hours, at(10, 23), at(11, 5, 30)), false, 'started already tonight');
  assert.equal(isDue(hours, at(9, 23), at(10, 6)), false, 'the hours are over');
});

test('a task that takes hours stops when its hours end, unless it was started by hand', { skip }, async () => {
  const may = async (now: Date, payload = {}) => (await mayCarryOn(db, 'index-streams', payload, now)).ok;
  assert.equal(await may(at(10, 12)), true, 'nothing set: as it always was');
  await saveScheduleRule(db, 'index-streams', { at: '23:00', until: '06:00' });
  assert.deepEqual([await may(at(10, 23, 30)), await may(at(11, 5, 59)), await may(at(11, 6)), await may(at(10, 12))], [true, true, false, false]);
  assert.equal(await may(at(10, 12), { manual: true }), true);
  await saveScheduleRule(db, 'index-streams', null);
});

test('the usual interval gives way to an admin’s own schedule, and comes back when it is reset', { skip }, async () => {
  const queued = async (kind: string) => (await db.query(`select 1 from job where kind = $1`, [kind])).rowCount;
  await saveScheduleRule(db, 'scan-all', { off: true });
  const stop = startWorker(db, {}, [{ kind: 'scan-all', everyMs: 3_600_000 }, { kind: 'backup', everyMs: 3_600_000 }]);
  for (let i = 0; i < 100 && !(await queued('backup')); i++) await new Promise((r) => setTimeout(r, 20));
  await stop();
  assert.deepEqual([await queued('scan-all'), await queued('backup')], [0, 1], 'only the one without a rule starts with the server');

  await saveScheduleRule(db, 'scan-all', { at: '02:30' });
  await runOwnSchedules(db, ['scan-all'], at(10, 12));
  assert.equal(await queued('scan-all'), 0);
  await runOwnSchedules(db, ['backup'], at(10, 2, 30));
  assert.equal(await queued('scan-all'), 0, 'a task this server does not run is left alone');
  await runOwnSchedules(db, ['scan-all'], at(10, 2, 30));
  await runOwnSchedules(db, ['scan-all'], at(10, 2, 31));
  assert.equal(await queued('scan-all'), 1);
});

test('an admin sets when a task runs, within what the task allows', { skip }, async () => {
  const app = buildApp({ db });
  const put = async (kind: string, payload: object) => (await app.inject({ method: 'PUT', url: `/api/system/tasks/${kind}/schedule`, payload })).statusCode;
  const task = async (kind: string) => (await app.inject({ url: '/api/system/status' })).json().tasks.find((t: { kind: string }) => t.kind === kind);
  assert.equal(await put('scan-all', { at: '02:30' }), 200);
  assert.deepEqual((await task('scan-all')).schedule, { at: '02:30' });
  assert.equal(await put('analyze-audio', { at: '01:00', until: '07:00' }), 200, 'analysis can move to the night too');
  for (const [kind, bad] of [['scan-all', { at: '25:00' }], ['scan-all', { every: 0 }], ['scan-all', { every: 200 }], ['scan-all', {}], ['scan-all', { every: 2, off: true }],
    ['search-missing', { every: 1 }], ['index-streams', { off: true }], ['rss-sync', { every: 2 }], ['analyze-audio', { at: '03:00' }], ['analyze-audio', { at: '03:00', until: '03:00' }], ['scan-all', { at: '03:00', until: '04:00' }], ['scan-all', { until: '04:00' }], ['release-radar', { every: 168 }], ['not-a-task', { every: 2 }]] as const) assert.equal(await put(kind, bad), 400, `${kind} ${JSON.stringify(bad)}`);
  assert.deepEqual((await task('scan-all')).schedule, { at: '02:30' }, 'a refused change leaves the old one');
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/system/tasks/scan-all/schedule' })).statusCode, 204);
  assert.equal((await task('scan-all')).schedule, null);
  await app.close();
});
