import { readFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Runs the real server (no metadata keys, so no network) against a throwaway database, and the Vite dev app in front.
const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const db = new URL(process.env.DATABASE_URL ?? env.DATABASE_URL!);
db.pathname = '/muse_e2e';
process.env.E2E_DATABASE_URL = db.href;

export default defineConfig({
  testDir: '.',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:5174', trace: 'retain-on-failure' },
  webServer: [
    { command: 'node e2e/mocks.ts', cwd: '..', port: 4200, reuseExistingServer: false },
    { command: 'node e2e/reset-db.ts && node apps/server/src/main.ts', cwd: '..', port: 4100, env: { DATABASE_URL: db.href, PORT: '4100', TMDB_API_KEY: '', TVDB_API_KEY: '', ACOUSTID_KEY: '' }, reuseExistingServer: false },
    { command: 'pnpm --filter @muse/web exec vite --host 127.0.0.1 --port 5174 --strictPort --bypass-lock', cwd: '..', port: 5174, env: { MUSE_API: 'http://127.0.0.1:4100' }, reuseExistingServer: false },
  ],
});
