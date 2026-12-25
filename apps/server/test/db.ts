// Test helper: a throwaway schema per test file, migrated, dropped afterwards.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { resolveServerAsset } from '../src/paths.ts';

export const url = process.env.DATABASE_URL;
process.env.MUSE_SECRET_KEY ??= 'muse-tests-only'; // tests never touch the real key file
export const skip = !url && 'DATABASE_URL not set';

/** A throwaway schema with nothing in it: for a test that runs the migrations itself. */
export async function emptyDb(name: string) {
  const schema = `test_${name}_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`create schema ${schema}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema},public` });
  return {
    db,
    async drop() {
      await db.query(`drop schema ${schema} cascade`);
      await db.end();
    },
  };
}

/**
 * `before` tests a migration's backfill: migrations named below `before.migration` run first, then `before.seed`
 * fills the old schema, then the rest run over that data.
 */
export async function testDb(name: string, before?: { migration: string; seed: (c: pg.PoolClient) => Promise<void> }) {
  const { db, drop } = await emptyDb(name);
  const c = await db.connect();
  try {
    if (before) {
      const dir = resolveServerAsset('migrations');
      await c.query('create table schema_migration (name text primary key, applied_at timestamptz not null default now())');
      for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < before.migration).sort()) {
        await c.query(await readFile(join(dir, file), 'utf8'));
        await c.query('insert into schema_migration (name) values ($1)', [file]);
      }
      await before.seed(c);
    }
    await migrate(c);
  } finally {
    c.release();
  }
  return { db, drop };
}
