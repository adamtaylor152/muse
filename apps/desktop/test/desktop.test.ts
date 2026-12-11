import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { generateReleaseManifests } from '../scripts/gen-update-manifests.ts';
import { resolveDesktopDirs, resolveResources } from '../src/paths.ts';
import { buildPostgresConfig, findFreePort, startPostgres } from '../src/postgres.ts';
import { buildServerEnv } from '../src/server.ts';
import { DEFAULT_SETTINGS, loadSettings, sanitizeSettings, saveSettings } from '../src/settings.ts';
import { splashDataUrl } from '../src/splash.ts';

describe('desktop paths and settings', () => {
  it('resolves macOS, Windows, and Linux desktop directories', () => {
    const mac = resolveDesktopDirs({}, 'darwin', '/Users/sam');
    assert.equal(mac.dataDir, '/Users/sam/Library/Application Support/Muse 360');
    assert.equal(mac.pgDataDir, '/Users/sam/Library/Application Support/Muse 360/pgdata');
    assert.equal(mac.cacheDir, '/Users/sam/Library/Caches/Muse 360');

    const win = resolveDesktopDirs(
      { APPDATA: 'C:\\Users\\sam\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' },
      'win32',
      'C:\\Users\\sam',
    );
    assert.equal(win.configDir, 'C:\\Users\\sam\\AppData\\Roaming\\Muse360');
    assert.equal(win.pgDataDir, 'C:\\Users\\sam\\AppData\\Local\\Muse360\\pgdata');

    const linux = resolveDesktopDirs({}, 'linux', '/home/sam');
    assert.equal(linux.configDir, '/home/sam/.config/muse');
    assert.equal(linux.pgDataDir, '/home/sam/.local/share/muse/pgdata');
  });

  it('loads, sanitizes, and atomically saves desktop.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'muse-desktop-test-'));
    try {
      const file = join(dir, 'desktop.json');
      const initial = await loadSettings(file);
      assert.equal(initial.port, DEFAULT_SETTINGS.port);
      assert.equal(initial.lanAccess, false);

      const cleaned = sanitizeSettings({ port: 80, lanAccess: true, windowBounds: { width: 200, height: 900 } });
      assert.equal(cleaned.port, 4000); // below 1024 rejected
      assert.equal(cleaned.lanAccess, true);
      assert.equal(cleaned.windowBounds.width, DEFAULT_SETTINGS.windowBounds.width); // below 640 rejected
      assert.equal(cleaned.windowBounds.height, 900);

      await saveSettings(file, { ...DEFAULT_SETTINGS, port: 4123, lanAccess: true });
      const reloaded = await loadSettings(file);
      assert.equal(reloaded.port, 4123);
      assert.equal(reloaded.lanAccess, true);

      // Concurrent saves to the same target file must serialize without ENOENT temp collisions.
      await Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          saveSettings(file, { ...DEFAULT_SETTINGS, port: 4000 + i, lanAccess: i % 2 === 0 }),
        ),
      );
      const afterConcurrent = await loadSettings(file);
      assert.equal(afterConcurrent.port, 4029);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('pins immutable release URLs and SHA-256 digests in desktop-bins.manifest.json', async () => {
    const manifestPath = join(import.meta.dirname, '..', '..', '..', 'scripts', 'desktop-bins.manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      targets: Record<string, Record<string, { url: string; sha256: string }>>;
    };
    for (const [target, tools] of Object.entries(manifest.targets)) {
      for (const [tool, entry] of Object.entries(tools)) {
        assert.doesNotMatch(entry.url, /\/(download|redirect)\/latest\//, `${target}.${tool} must not use a rolling latest URL`);
        assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${target}.${tool} must pin a 64-char sha256 digest`);
      }
    }
  });
});

describe('embedded PostgreSQL 17 supervisor', () => {
  it('generates safe desktop postgresql.conf for POSIX and Windows', () => {
    const posix = buildPostgresConfig(54329, '/Users/sam/Library/Logs/Muse 360', 'darwin');
    assert.match(posix, /listen_addresses = '127\.0\.0\.1'/);
    assert.match(posix, /port = 54329/);
    assert.doesNotMatch(posix, /dynamic_shared_memory_type = 'windows'/);

    const win = buildPostgresConfig(54330, "C:\\Users\\O'Brien\\AppData\\Local\\Muse360\\logs", 'win32');
    assert.match(win, /log_directory = 'C:\/Users\/O''Brien\/AppData\/Local\/Muse360\/logs'/);
    assert.match(win, /dynamic_shared_memory_type = 'windows'/);
  });

  it('falls back to a free port when preferred port is already in use', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    try {
      const addr = blocker.address();
      assert.ok(addr && typeof addr === 'object');
      const picked = await findFreePort(addr.port, '127.0.0.1');
      assert.notEqual(picked, addr.port);
      assert.ok(picked > 1024);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it('skips embedded cluster when externalDatabaseUrl is configured', async () => {
    const started = await startPostgres({
      pgBinDir: '/nonexistent/pg/bin',
      pgDataDir: '/nonexistent/pgdata',
      logDir: '/nonexistent/logs',
      externalDatabaseUrl: 'postgres://muse:secret@10.0.0.5:5432/muse',
    });
    assert.equal(started.managed, false);
    assert.equal(started.databaseUrl, 'postgres://muse:secret@10.0.0.5:5432/muse');
    await started.stop();
  });
});

describe('server supervisor env and splash', () => {
  it('wires bundled resource env vars into the Node 24 server process', () => {
    const dirs = resolveDesktopDirs({ MUSE_DATA_DIR: '/data/muse' }, 'linux', '/home/sam');
    const resources = resolveResources({ packaged: true, resourcesPath: '/opt/Muse360/resources', platform: 'linux' });
    const env = buildServerEnv({
      dirs,
      resources,
      databaseUrl: 'postgres://muse@127.0.0.1:54329/muse',
      pgBinDir: resources.pgBinDir,
      port: 4000,
      host: '127.0.0.1',
      baseEnv: {},
    });
    assert.equal(env.MUSE_DESKTOP, '1');
    assert.equal(env.MUSE_BIN_DIR, '/opt/Muse360/resources/bin');
    assert.equal(env.PG_BIN, '/opt/Muse360/resources/postgres/bin');
    assert.equal(env.DATABASE_URL, 'postgres://muse@127.0.0.1:54329/muse');
    assert.equal(env.HOST, '127.0.0.1');
    assert.equal(env.PORT, '4000');
  });

  it('escapes HTML in splash screen status text', () => {
    const url = splashDataUrl('<script>alert(1)</script>');
    assert.ok(url.startsWith('data:text/html;charset=utf-8,'));
    const decoded = decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length));
    assert.ok(decoded.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });
});

describe('release update manifest generator', () => {
  it('merges multi-arch macOS, Windows, and Linux artifacts into electron-updater manifests and SHA256SUMS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'muse-release-manifests-'));
    try {
      await writeFile(join(dir, 'Muse360-0.2.0-mac-arm64.zip'), 'mac-arm64-zip');
      await writeFile(join(dir, 'Muse360-0.2.0-mac-x64.zip'), 'mac-x64-zip');
      await writeFile(join(dir, 'Muse360-0.2.0-mac-arm64.dmg'), 'mac-arm64-dmg');
      await writeFile(join(dir, 'Muse360-0.2.0-win-x64.exe'), 'win-installer');
      await writeFile(join(dir, 'Muse360-0.2.0-linux-x86_64.AppImage'), 'linux-x64-appimage');
      await writeFile(join(dir, 'Muse360-0.2.0-linux-arm64.AppImage'), 'linux-arm64-appimage');
      await writeFile(join(dir, 'Muse360-0.2.0-linux-amd64.deb'), 'linux-deb');

      const written = await generateReleaseManifests(dir, '0.2.0', '2026-12-10T22:00:00.000Z');
      assert.deepEqual(written.sort(), ['SHA256SUMS.txt', 'latest-linux-arm64.yml', 'latest-linux.yml', 'latest-mac.yml', 'latest.yml']);

      const macYml = await readFile(join(dir, 'latest-mac.yml'), 'utf8');
      assert.match(macYml, /version: 0\.2\.0/);
      assert.match(macYml, /url: Muse360-0\.2\.0-mac-arm64\.zip/);
      assert.match(macYml, /url: Muse360-0\.2\.0-mac-x64\.zip/);

      const winYml = await readFile(join(dir, 'latest.yml'), 'utf8');
      assert.match(winYml, /path: Muse360-0\.2\.0-win-x64\.exe/);

      const linuxX64Yml = await readFile(join(dir, 'latest-linux.yml'), 'utf8');
      assert.match(linuxX64Yml, /path: Muse360-0\.2\.0-linux-x86_64\.AppImage/);

      const linuxArmYml = await readFile(join(dir, 'latest-linux-arm64.yml'), 'utf8');
      assert.match(linuxArmYml, /path: Muse360-0\.2\.0-linux-arm64\.AppImage/);

      const sums = await readFile(join(dir, 'SHA256SUMS.txt'), 'utf8');
      assert.equal(sums.trim().split('\n').length, 7);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
