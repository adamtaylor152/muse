import { Tmdb } from '@muse/metadata';
import pg from 'pg';
import { buildApp } from './app.ts';
import { migrate } from './migrate.ts';

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const client = await db.connect();
try {
  await migrate(client);
} finally {
  client.release();
}

const key = process.env.TMDB_API_KEY;
const app = buildApp({ db, tmdb: key ? new Tmdb({ apiKey: key }) : undefined });
const port = Number(process.env.PORT ?? 4000);
await app.listen({ port, host: process.env.HOST ?? '127.0.0.1' });
console.log(`MUSE server on http://localhost:${port}${key ? '' : ' (no TMDB_API_KEY: discovery and adding are disabled)'}`);
