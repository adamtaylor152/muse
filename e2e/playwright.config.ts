import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

// Runs the app the way a deployment does: the production web build served by the real server on one port (no metadata
// keys, so no network), against a throwaway database, with mock indexer, qBittorrent and Plex alongside.
// .env is optional (CI sets DATABASE_URL directly).
const env = Object.fromEntries((existsSync(new URL('../.env', import.meta.url)) ? readFileSync(new URL('../.env', import.meta.url), 'utf8') : '').split('\n').filter((l) => l.includes('=') && !l.startsWith('#')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const db = new URL(process.env.DATABASE_URL ?? env.DATABASE_URL!);
// E2E_PORT moves one run out of another's way (its own app port, stand-ins, database and results), so the browsers can
// be run side by side: build once, then E2E_PORT=4310 E2E_BUILT=1 pnpm e2e --project=firefox, and so on. The stand-ins
// move for the player's specs only; the others name port 4200.
const port = Number(process.env.E2E_PORT ?? 4100);
process.env.E2E_PORT = String(port);
db.pathname = port === 4100 ? '/muse_e2e' : `/muse_${port}_e2e`;
process.env.E2E_DATABASE_URL = db.href;
const e2eSecretKey = process.env.MUSE_SECRET_KEY || 'muse-e2e-throwaway-secret-key';
process.env.MUSE_SECRET_KEY = e2eSecretKey;
// Its own cache: another Muse on this machine clears out pictures of files it does not know.
const cache = join(tmpdir(), port === 4100 ? 'muse-e2e-cache' : `muse-${port}-e2e-cache`);

export default defineConfig({
  testDir: '.',
  workers: 1,
  ...(port === 4100 ? {} : { outputDir: `../test-results/${port}` }),
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure' },
  // Everything runs in Chromium. The player runs in Firefox and WebKit as well: playing video is where browsers differ.
  projects: [
    { name: 'chromium', use: { browserName: 'chromium' } },
    { name: 'firefox', testMatch: /player(-formats)?\.spec\.ts/, use: { browserName: 'firefox' } },
    { name: 'webkit', testMatch: /player(-formats)?\.spec\.ts/, use: { browserName: 'webkit' } },
  ],
  webServer: [
    { command: 'node e2e/mocks.ts', cwd: '..', port: port + 100, env: { E2E_MOCK_PORT: String(port + 100) }, reuseExistingServer: false },
    { command: `${process.env.E2E_BUILT ? '' : 'pnpm build && '}node e2e/reset-db.ts && node apps/server/src/main.ts`, cwd: '..', port, timeout: 120_000, env: { DATABASE_URL: db.href, PORT: String(port), MUSE_CACHE_DIR: cache, TMDB_API_KEY: '', TVDB_API_KEY: '', ACOUSTID_KEY: '', MUSE_AGGREGATOR_URL: 'off', MUSE_PLEX_TV_URL: `http://127.0.0.1:${port + 100}/plextv`, MUSE_SECRET_KEY: e2eSecretKey }, reuseExistingServer: false },
  ],
});
