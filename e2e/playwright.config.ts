import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

// Runs the app the way a deployment does: the production web build served by the real server on one port (no metadata
// keys, so no network), against a throwaway database, with mock indexer, qBittorrent and Plex alongside.
// .env is optional (CI sets DATABASE_URL directly).
const env = Object.fromEntries((existsSync(new URL('../.env', import.meta.url)) ? readFileSync(new URL('../.env', import.meta.url), 'utf8') : '').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const db = new URL(process.env.DATABASE_URL ?? env.DATABASE_URL!);
db.pathname = '/muse_e2e';
process.env.E2E_DATABASE_URL = db.href;
const e2eSecretKey = process.env.MUSE_SECRET_KEY || 'muse-e2e-throwaway-secret-key';
process.env.MUSE_SECRET_KEY = e2eSecretKey;

export default defineConfig({
  testDir: '.',
  workers: 1,
  use: { baseURL: 'http://127.0.0.1:4100', trace: 'retain-on-failure' },
  // Everything runs in Chromium. The player runs in Firefox and WebKit as well: playing video is where browsers differ.
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', testMatch: 'player.spec.ts', use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: 'player.spec.ts', use: { browserName: 'webkit' } },
  ],
  webServer: [
    { command: 'node e2e/mocks.ts', cwd: '..', port: 4200, reuseExistingServer: false },
    { command: 'pnpm build && node e2e/reset-db.ts && node apps/server/src/main.ts', cwd: '..', port: 4100, timeout: 120_000, env: { DATABASE_URL: db.href, PORT: '4100', TMDB_API_KEY: '', TVDB_API_KEY: '', ACOUSTID_KEY: '', MUSE_AGGREGATOR_URL: 'off', MUSE_PLEX_TV_URL: 'http://127.0.0.1:4200/plextv', MUSE_SECRET_KEY: e2eSecretKey }, reuseExistingServer: false },
  ],
});
