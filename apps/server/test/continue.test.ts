import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { hashPassword } from '../src/auth.ts';
import { refreshPlays } from '../src/plays.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('continue')); });
after(async () => { if (url) await drop(); });

test('continue watching: what you stopped partway, and the next episode you haven’t seen; yours only, recent only', { skip }, async () => {
  const app = buildApp({ db });
  const pw = await hashPassword('a password');
  await db.query(`insert into app_user (username, password_hash, roles, plex_id) values ('kid', $1, '{request}', '501'), ('sib', $1, '{request}', '502')`, [pw]);
  const { rows: [srv] } = await db.query(`insert into media_server (kind, name, settings) values ('plex', 'Home', '{"url":"http://pms","token":"t"}') returning id`);
  const work = async (kind: string, title: string) => (await db.query(`insert into work (kind, title, added_at) values ($1, $2, now()) returning id`, [kind, title])).rows[0].id as string;
  const episodes = async (workId: string, n: number) => {
    const ids: string[] = [];
    for (let e = 1; e <= n; e++) {
      const { rows: [u] } = await db.query(`insert into unit (work_id, kind, title, numbering) values ($1, 'episode', $2, jsonb_build_object('aired', jsonb_build_object('season', 1, 'episode', $3::int))) returning id`, [workId, `Ep ${e}`, e]);
      await db.query(`insert into media_item (server_id, key, section_key, type, title, season, episode, work_id, unit_id, match) values ($1, $2, '2', 'episode', $3, 1, $4, $5, $6, 'matched')`, [srv.id, `${workId}-${e}`, `Ep ${e}`, e, workId, u.id]);
      ids.push(u.id);
    }
    return ids;
  };
  let n = 0;
  /** A play `ago` ago, `pos` of `dur` minutes in (finished when dur is null: a mark). */
  const play = (account: string, workId: string, unitId: string | null | undefined, ago: string, pos: number, dur: number | null) => db.query(
    `insert into play_event (server_id, session, item_key, account, media_type, title, work_id, unit_id, state, position_ms, duration_ms, source, at)
     values ($1, $2, $3, $4, $5, 't', $6, $7, 'stopped', $8, $9, 'plex_history', now() - $10::interval)`,
    [srv.id, `p${n++}`, unitId ?? workId, account, unitId ? 'episode' : 'movie', workId, unitId, pos * 60_000, dur === null ? null : dur * 60_000, ago]);

  const film = await work('movie', 'Dune');
  const show = await work('series', 'Severance');
  const [s1, s2, s3] = await episodes(show, 3);
  const other = await work('series', 'Shōgun');
  const [o1] = await episodes(other, 2);
  const done = await work('series', 'The Bear');
  const [, d2] = await episodes(done, 2);
  await play('501', film, null, '1 day', 30, 120); // 90 minutes left
  await play('501', show, s1, '2 hours', 50, 50); // finished: episode 2 is next
  await play('501', other, o1, '3 days', 10, 50); // stopped partway
  await play('501', done, d2, '1 hour', 30, 30); // finished the last one: nothing next
  await play('501', await work('movie', 'Old'), null, '100 days', 30, 120); // too long ago
  await play('501', await work('movie', 'Tiny'), null, '1 hour', 0.5, 120); // under a minute in
  await play('502', await work('movie', 'Theirs'), null, '1 hour', 30, 120); // someone else's
  await refreshPlays(db);

  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'kid', password: 'a password' } })).headers['set-cookie']).split(';')[0]!;
  const get = async () => (await app.inject({ url: '/api/me/continue', headers: { cookie } })).json() as Record<string, unknown>[];
  const rows = await get();
  assert.deepEqual(rows.map((r) => [r.workId, r.kind, r.unitId, r.season, r.episode, r.episodeTitle, r.positionMs, r.durationMs]), [
    [show, 'next', s2, 1, 2, 'Ep 2', null, null],
    [film, 'resume', null, null, null, null, 30 * 60_000, 120 * 60_000],
    [other, 'resume', o1, 1, 1, 'Ep 1', 10 * 60_000, 50 * 60_000],
  ]);

  // Marking episode 2 watched moves it on to episode 3.
  await play('501', show, s2, '1 minute', 0, null);
  await refreshPlays(db);
  assert.equal((await get())[0]!.unitId, s3);
  assert.equal((await app.inject({ url: '/api/me/continue' })).statusCode, 401);
  await app.close();
});
