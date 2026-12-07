import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { buildApp } from '../src/app.ts';
import { backupJob } from '../src/routes-people.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
let bin: string;
let dir: string;
before(async () => {
  if (url) ({ db, drop } = await testDb('backup'));
  // Stand-in Postgres tools: never touch a real database from a test.
  bin = await mkdtemp(join(tmpdir(), 'muse-pgbin-'));
  dir = await mkdtemp(join(tmpdir(), 'muse-backups-'));
  await writeFile(join(bin, 'pg_dump'), '#!/bin/sh\nprintf PGDMP-fake\n');
  await writeFile(join(bin, 'pg_restore'), `#!/bin/sh\necho "$@" > "${bin}/restore-args"\n`);
  await chmod(join(bin, 'pg_dump'), 0o755);
  await chmod(join(bin, 'pg_restore'), 0o755);
  process.env.PG_BIN = bin;
});
after(async () => {
  delete process.env.PG_BIN;
  if (url) await drop();
  await rm(bin, { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
});

test('daily backups go to the chosen folder and keep the newest N', { skip }, async () => {
  for (const d of ['2026-11-01', '2026-11-02', '2026-11-03']) await writeFile(join(dir, `muse-${d}.dump`), 'old');
  await writeFile(join(dir, 'notes.txt'), 'keep me');
  await db.query(`insert into setting (key, value) values ('backup', $1)`, [{ dir, keep: 2 }]);
  await backupJob(db);
  const files = (await readdir(dir)).sort();
  const today = `muse-${new Date().toISOString().slice(0, 10)}.dump`;
  assert.deepEqual(files, ['muse-2026-11-03.dump', today, 'notes.txt'].sort());
  assert.equal(await readFile(join(dir, today), 'utf8'), 'PGDMP-fake');
});

test('restore checks the file, saves a safety backup first, then restores', { skip }, async () => {
  const app = buildApp({ db });
  const bad = await app.inject({ method: 'POST', url: '/api/backup/restore', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('hello') });
  assert.equal(bad.statusCode, 400);
  const ok = await app.inject({ method: 'POST', url: '/api/backup/restore', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from('PGDMP-real-enough') });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(await readFile(ok.json().safetyBackup, 'utf8'), 'PGDMP-fake');
  assert.match(await readFile(join(bin, 'restore-args'), 'utf8'), /--clean --if-exists --no-owner --single-transaction --dbname/);
  await app.close();
});
