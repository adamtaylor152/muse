// Fresh database before the e2e server starts, so first-run setup always shows.
import { createRequire } from 'node:module';

const pg = createRequire(new URL('../apps/server/package.json', import.meta.url))('pg');
const target = new URL(process.env.DATABASE_URL!);
if (!target.pathname.endsWith('_e2e')) throw new Error('Refusing to reset a database whose name doesn’t end in _e2e');
const admin = new URL(target);
admin.pathname = '/postgres';
const c = new pg.Client({ connectionString: admin.href });
await c.connect();
await c.query(`drop database if exists ${target.pathname.slice(1)} with (force)`);
await c.query(`create database ${target.pathname.slice(1)}`);
await c.end();
