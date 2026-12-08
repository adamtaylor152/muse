// Test helper: a throwaway schema per test file, migrated, dropped afterwards.
import pg from 'pg';
import { migrate } from '../src/migrate.ts';

export const url = process.env.DATABASE_URL;
process.env.MUSE_SECRET_KEY ??= 'muse-tests-only'; // tests never touch the real key file
export const skip = !url && 'DATABASE_URL not set';

export async function testDb(name: string) {
  const schema = `test_${name}_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  // Into public first: with only the test schema on the search path, the first migration would put it there, and dropping
  // that schema would take it from every other test file running at the same time (a fresh database, as in CI).
  await admin.query(`create extension if not exists pg_trgm schema public`).catch(() => {}); // another file won the race
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  const c = await db.connect();
  await migrate(c);
  c.release();
  return {
    db,
    async drop() {
      await db.query(`drop schema ${schema} cascade`);
      await db.end();
    },
  };
}
