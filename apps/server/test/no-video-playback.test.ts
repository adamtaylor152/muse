// Muse 360 plays no films or shows. What an earlier build of the player left behind is closed, and nothing of a person's
// history is lost. (That no route plays video is checked in the route sweep of access.test.ts.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { setSetting } from '../src/jobs.ts';
import { skip, testDb } from './db.ts';

test('leaving the player behind ends what was open, keeps history, and an old "Muse" Play button choice reads as none', { skip }, async () => {
  const { db, drop } = await testDb('no_video', {
    migration: '0077_no_video_playback.sql',
    async seed(c) {
      const { rows: [u] } = await c.query(`insert into app_user (username, password_hash, roles) values ('ana', $1, '{request}') returning id`, [await hashPassword('a password')]);
      const { rows: [w] } = await c.query(`insert into work (kind, title, added_at) values ('movie', 'Sintel', now()) returning id`);
      const { rows: [f] } = await c.query(`insert into file (work_id, path, size) values ($1, '/m/Sintel.mkv', 1) returning id`, [w.id]);
      await c.query(`insert into playback_session (user_id, file_id, work_id, state, updated_at) values ($1, $2, $3, 'playing', now() - interval '1 hour')`, [u.id, f.id, w.id]);
      await c.query(`insert into watch_state (user_id, work_id, position_ms, duration_ms) values ($1, $2, 120000, 888000)`, [u.id, w.id]);
      await c.query(`insert into job (kind) values ('analyze-video'), ('reap-playback'), ('scan-all')`);
    },
  });
  const app = buildApp({ db });
  try {
    assert.deepEqual((await db.query(`select stopped_at = updated_at as closed from playback_session`)).rows, [{ closed: true }]);
    assert.deepEqual((await db.query(`select kind from job`)).rows, [{ kind: 'scan-all' }], 'jobs nothing can run any more are gone, others stay');
    assert.equal((await db.query(`select position_ms::int as ms from watch_state`)).rows[0].ms, 120_000);

    const { rows: [{ id }] } = await db.query(`select id from app_user`);
    await setSetting(db, `playTarget:${id}`, 'muse');
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'ana', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
    const target = async () => (await app.inject({ url: '/api/me/play-target', headers: { cookie } })).json();
    const put = (t: string | null) => app.inject({ method: 'PUT', url: '/api/me/play-target', headers: { cookie }, payload: { target: t } });
    assert.deepEqual(await target(), { target: null });
    assert.equal((await put('muse')).statusCode, 400);
    assert.equal((await put('jellyfin')).statusCode, 200);
    assert.deepEqual(await target(), { target: 'jellyfin' });
  } finally {
    await app.close();
    await drop();
  }
});
