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
