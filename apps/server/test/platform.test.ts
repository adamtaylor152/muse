import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolve7zCandidates, resolveBin } from '../src/bins.ts';
import { buildScriptInvocation } from '../src/hooks.ts';
import { keyFile } from '../src/secrets.ts';
import {
  cacheDir,
  configDir,
  dataDir,
  isAbsoluteCrossPlatform,
  isPathInside,
  isRunningInContainer,
  logDir,
  normalizeRootPath,
  sanitizeFilenameSegment,
} from '../src/paths.ts';

describe('cross-platform paths', () => {
  it('resolves OS-standard config, data, cache, and log directories', () => {
    assert.equal(configDir({}, 'darwin', '/Users/alice'), '/Users/alice/Library/Application Support/Muse 360');
    assert.equal(cacheDir({}, 'darwin', '/Users/alice'), '/Users/alice/Library/Caches/Muse 360');
    assert.equal(logDir({}, 'darwin', '/Users/alice'), '/Users/alice/Library/Logs/Muse 360');

    assert.equal(
      configDir({ APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, 'win32', 'C:\\Users\\alice'),
      'C:\\Users\\alice\\AppData\\Roaming\\Muse360',
    );
    assert.equal(
      dataDir({ LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }, 'win32', 'C:\\Users\\alice'),
      'C:\\Users\\alice\\AppData\\Local\\Muse360',
    );
    assert.equal(
      cacheDir({ LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }, 'win32', 'C:\\Users\\alice'),
      'C:\\Users\\alice\\AppData\\Local\\Muse360\\cache',
    );

    assert.equal(configDir({}, 'linux', '/home/alice'), '/home/alice/.config/muse');
    assert.equal(dataDir({}, 'linux', '/home/alice'), '/home/alice/.local/share/muse');
    assert.equal(cacheDir({}, 'linux', '/home/alice'), '/home/alice/.cache/muse');
    assert.equal(
      configDir({ XDG_CONFIG_HOME: '/srv/xdg' }, 'linux', '/home/alice'),
      '/srv/xdg/muse',
    );
  });

  it('honors explicit Docker / desktop env overrides', () => {
    assert.equal(configDir({ MUSE_CONFIG_DIR: '/config' }, 'darwin', '/Users/alice'), '/config');
    assert.equal(cacheDir({ MUSE_CACHE_DIR: '/cache' }, 'win32', 'C:\\Users\\alice'), '/cache');
    assert.equal(configDir({ MUSE_DATA_DIR: '/opt/muse-data' }, 'linux', '/home/alice'), '/opt/muse-data');
    assert.equal(isRunningInContainer({ MUSE_DESKTOP: '1' }, 'linux'), false);
    assert.equal(isRunningInContainer({}, 'darwin'), false);
    assert.equal(isRunningInContainer({}, 'win32'), false);
  });

  it('preserves legacy ~/.config/muse/secret.key when upgrading implicit defaults', () => {
    const legacyMac = '/Users/alice/.config/muse/secret.key';
    const newMac = '/Users/alice/Library/Application Support/Muse 360/secret.key';

    // Existing legacy key without new key -> reuse legacy key
    assert.equal(keyFile({}, 'darwin', '/Users/alice', (p) => p === legacyMac), legacyMac);
    // Fresh install -> use OS-standard default
    assert.equal(keyFile({}, 'darwin', '/Users/alice', () => false), newMac);
    // New key already present -> prefer new key
    assert.equal(keyFile({}, 'darwin', '/Users/alice', (p) => p === legacyMac || p === newMac), newMac);
    // Explicit MUSE_CONFIG_DIR override -> always authoritative
    assert.equal(
      keyFile({ MUSE_CONFIG_DIR: '/config' }, 'darwin', '/Users/alice', (p) => p === legacyMac),
      '/config/secret.key',
    );
    // Desktop-generated implicit default dirs still preserve legacy key when no primary key exists
    assert.equal(
      keyFile(
        { MUSE_CONFIG_DIR: '/Users/alice/Library/Application Support/Muse 360', MUSE_CONFIG_DIR_IMPLICIT: '1' },
        'darwin',
        '/Users/alice',
        (p) => p === legacyMac,
      ),
      legacyMac,
    );
    // Linux with XDG_CONFIG_HOME preserves legacy ~/.config/muse/secret.key
    const legacyLinux = '/home/alice/.config/muse/secret.key';
    assert.equal(
      keyFile({ XDG_CONFIG_HOME: '/srv/xdg' }, 'linux', '/home/alice', (p) => p === legacyLinux),
      legacyLinux,
    );
    // Windows preserves legacy home/.config/muse/secret.key
    const legacyWin = 'C:\\Users\\alice\\.config\\muse\\secret.key';
    assert.equal(
      keyFile({ APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }, 'win32', 'C:\\Users\\alice', (p) => p === legacyWin),
      legacyWin,
    );
  });

  it('normalizes POSIX, Windows drive, and UNC root paths safely', () => {
    assert.equal(normalizeRootPath('/media/movies///', 'linux'), '/media/movies');
    assert.equal(normalizeRootPath('/', 'linux'), '/');
    assert.equal(normalizeRootPath('c:\\', 'win32'), 'C:\\');
    assert.equal(normalizeRootPath('D:\\Media\\Movies\\', 'win32'), 'D:\\Media\\Movies');
    assert.equal(normalizeRootPath('\\\\nas\\media\\', 'win32'), '\\\\nas\\media');
  });

  it('checks path containment across separators and Windows drive casing', () => {
    assert.equal(isPathInside('/media/movies', '/media/movies/Dune (2021)', 'linux'), true);
    assert.equal(isPathInside('/media/movies', '/media/movies2/Dune (2021)', 'linux'), false);
    assert.equal(isPathInside('/media/movies', '/media/movies\\Dune/x', 'linux'), false);
    assert.equal(isPathInside('D:\\Movies', 'd:\\movies\\Dune (2021)\\Dune.mkv', 'win32'), true);
    assert.equal(isPathInside('D:\\', 'D:\\Movies', 'win32'), true);
    assert.equal(isPathInside('D:\\Movies', 'D:\\MoviesExtra\\Film', 'win32'), false);
  });

  it('recognizes absolute paths on POSIX and Windows', () => {
    assert.equal(isAbsoluteCrossPlatform('/usr/local/bin/hook.sh'), true);
    assert.equal(isAbsoluteCrossPlatform('C:\\scripts\\hook.ps1'), true);
    assert.equal(isAbsoluteCrossPlatform('\\\\server\\share\\hook.cmd'), true);
    assert.equal(isAbsoluteCrossPlatform('relative/hook.sh'), false);
    assert.equal(isAbsoluteCrossPlatform(''), false);
  });

  it('sanitizes filenames for macOS, Linux, and Windows NTFS', () => {
    assert.equal(sanitizeFilenameSegment('Dune: Part Two? '), 'Dune Part Two');
    assert.equal(sanitizeFilenameSegment('Trailing dots...'), 'Trailing dots');
    assert.equal(sanitizeFilenameSegment('CON'), 'CON_');
    assert.equal(sanitizeFilenameSegment('aux.mkv'), 'aux_.mkv');
    assert.equal(sanitizeFilenameSegment('aux.tar.gz'), 'aux_.tar.gz');
    assert.equal(sanitizeFilenameSegment('NUL'), 'NUL_');
    assert.equal(sanitizeFilenameSegment('COM1'), 'COM1_');
    assert.equal(sanitizeFilenameSegment('Normal Title (2024)'), 'Normal Title (2024)');
  });

  it('dispatches Windows script hooks via explicit interpreters and POSIX/native binaries directly', () => {
    const cmd = buildScriptInvocation('C:\\Hooks\\import.cmd', ['Dune', '100%'], 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' });
    assert.equal(cmd.file, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(cmd.windowsVerbatimArguments, true);
    assert.deepEqual(cmd.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.match(cmd.args[3]!, /import\.cmd/);
    assert.match(cmd.args[3]!, /100%%/);

    const ps1 = buildScriptInvocation('C:\\Hooks\\import.ps1', ['arg1'], 'win32', {});
    assert.equal(ps1.file, 'powershell.exe');
    assert.deepEqual(ps1.args, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Hooks\\import.ps1', 'arg1']);

    const exe = buildScriptInvocation('C:\\Hooks\\import.exe', ['arg1'], 'win32', {});
    assert.equal(exe.file, 'C:\\Hooks\\import.exe');
    assert.deepEqual(exe.args, ['arg1']);

    const sh = buildScriptInvocation('/usr/local/bin/import.sh', ['arg1'], 'linux', {});
    assert.equal(sh.file, '/usr/local/bin/import.sh');
    assert.deepEqual(sh.args, ['arg1']);
  });
});

describe('cross-platform binary resolver', () => {
  it('prefers explicit env vars, then bundled MUSE_BIN_DIR, then PATH', () => {
    assert.equal(
      resolveBin('ffmpeg', { env: { MUSE_FFMPEG: '/custom/ffmpeg', MUSE_BIN_DIR: '/app/bin' }, platform: 'darwin', exists: () => true }),
      '/custom/ffmpeg',
    );
    assert.equal(
      resolveBin('ffmpeg', { env: { MUSE_BIN_DIR: '/app/bin' }, platform: 'darwin', exists: (p) => p === '/app/bin/ffmpeg' }),
      '/app/bin/ffmpeg',
    );
    assert.equal(
      resolveBin('ffprobe', { env: { MUSE_BIN_DIR: 'C:\\App\\bin' }, platform: 'win32', exists: (p) => p.endsWith('ffprobe.exe') }),
      'C:\\App\\bin\\ffprobe.exe',
    );
    assert.equal(
      resolveBin('fpcalc', { env: {}, platform: 'linux', exists: () => false }),
      'fpcalc',
    );
    assert.equal(
      resolveBin('bsdtar', { env: {}, platform: 'win32', exists: () => false }),
      'tar.exe',
    );
  });

  it('resolves 7zz/7z and bundled postgres client tools', () => {
    const sevenZ = resolve7zCandidates({
      env: { MUSE_BIN_DIR: '/app/bin' },
      platform: 'darwin',
      exists: (p) => p === '/app/bin/7zz',
    });
    assert.equal(sevenZ[0], '/app/bin/7zz');
    assert.ok(sevenZ.includes('7z'));

    assert.equal(
      resolveBin('pg_dump', {
        env: { MUSE_BIN_DIR: '/app/resources/bin' },
        platform: 'darwin',
        exists: (p) => p === '/app/resources/postgres/bin/pg_dump',
      }),
      '/app/resources/postgres/bin/pg_dump',
    );
    assert.equal(
      resolveBin('pg_restore', {
        env: { PG_BIN: 'C:\\Muse\\postgres\\bin' },
        platform: 'win32',
        exists: (p) => p === 'C:\\Muse\\postgres\\bin\\pg_restore.exe',
      }),
      'C:\\Muse\\postgres\\bin\\pg_restore.exe',
    );
  });
});
