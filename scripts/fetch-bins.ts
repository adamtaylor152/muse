// Stages bundled native sidecar binaries (Node 24, PostgreSQL 17, ffmpeg/ffprobe, fpcalc, 7z) into apps/desktop/resources/.
// Usage:
//   node scripts/fetch-bins.ts [--target darwin-arm64|darwin-x64|win32-x64|linux-x64|linux-arm64] [--out apps/desktop/resources]
//   node scripts/fetch-bins.ts --from-system   # Fast local dev mode: links/copies locally installed tools from PATH/Homebrew
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'scripts', 'desktop-bins.manifest.json');
const CACHE_ROOT = join(ROOT, '.cache', 'desktop-bins');

type ToolEntry = {
  url: string;
  sha256?: string;
  archive: 'tar.gz' | 'tar.xz' | 'zip' | 'zonky-jar' | 'raw';
  extract?: { from: string; to: string; executable?: boolean }[];
  toDir?: string;
  toFile?: string;
  findBinary?: string;
  findBinaries?: string[];
  optional?: boolean;
};

type Manifest = {
  versions: Record<string, string>;
  targets: Record<string, Record<string, ToolEntry>>;
};

const PG_KEEP_BINS = new Set([
  'postgres',
  'initdb',
  'pg_ctl',
  'pg_isready',
  'createdb',
  'pg_dump',
  'pg_restore',
]);

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const hasFlag = (flag: string) => process.argv.includes(flag);

async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  h.update(await readFile(path));
  return h.digest('hex');
}

async function downloadCached(url: string, cacheFile: string, expectedSha256?: string): Promise<string> {
  await mkdir(dirname(cacheFile), { recursive: true });
  if (!existsSync(cacheFile)) {
    let lastErr: Error | undefined;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        console.log(`Downloading ${url}${attempt > 1 ? ` (attempt ${attempt}/3)` : ''}…`);
        const res = await fetch(url, {
          redirect: 'follow',
          headers: { 'user-agent': 'Muse360-Builder/1.0' },
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
        const buf = Buffer.from(await res.arrayBuffer());
        await writeFile(cacheFile, buf);
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err as Error;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
    if (lastErr) throw lastErr;
  }
  const actual = await sha256File(cacheFile);
  if (expectedSha256 && expectedSha256.trim() && actual !== expectedSha256.trim().toLowerCase()) {
    await rm(cacheFile, { force: true });
    throw new Error(`SHA-256 mismatch for ${url}: expected ${expectedSha256}, got ${actual}`);
  }
  return cacheFile;
}

function extractArchive(archivePath: string, kind: ToolEntry['archive'], destDir: string) {
  if (kind === 'tar.gz' || kind === 'tar.xz') {
    execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
    return;
  }
  if (kind === 'zip' || kind === 'zonky-jar') {
    if (process.platform === 'win32') {
      execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
    } else {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', destDir], { stdio: 'inherit' });
    }
    return;
  }
  throw new Error(`Unsupported archive kind: ${kind}`);
}

async function findFilesByName(dir: string, wanted: Set<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (cur: string) => {
    for (const e of await readdir(cur, { withFileTypes: true }).catch(() => [])) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile() && wanted.has(e.name) && !found.has(e.name)) {
        found.set(e.name, full);
      }
    }
  };
  await walk(dir);
  return found;
}

/** Trims a PostgreSQL 17 distribution down to only runtime server, client backup tools, libraries, and share files. */
async function trimPostgresDir(pgRoot: string) {
  for (const drop of ['doc', 'include', 'man', 'symbols']) {
    await rm(join(pgRoot, drop), { recursive: true, force: true }).catch(() => undefined);
  }
  const binDir = join(pgRoot, 'bin');
  if (existsSync(binDir)) {
    for (const e of await readdir(binDir, { withFileTypes: true })) {
      const base = e.name.toLowerCase().replace(/\.exe$/, '');
      if (e.isFile() && !PG_KEEP_BINS.has(base) && !e.name.toLowerCase().endsWith('.dll')) {
        await rm(join(binDir, e.name), { force: true }).catch(() => undefined);
      }
    }
  }
}

async function stageFromSystem(outDir: string) {
  const isWin = process.platform === 'win32';
  const binDir = join(outDir, 'bin');
  await mkdir(binDir, { recursive: true });

  const which = (cmd: string): string | null => {
    try {
      const finder = isWin ? 'where' : 'which';
      const out = execFileSync(finder, [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return out.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null;
    } catch {
      return null;
    }
  };

  const candidates: [string, string[]][] = [
    [isWin ? 'node.exe' : 'node', ['node']],
    [isWin ? 'ffmpeg.exe' : 'ffmpeg', ['ffmpeg']],
    [isWin ? 'ffprobe.exe' : 'ffprobe', ['ffprobe']],
    [isWin ? 'fpcalc.exe' : 'fpcalc', ['fpcalc']],
    [isWin ? '7z.exe' : '7zz', ['7zz', '7z', '7za']],
  ];

  for (const [destName, names] of candidates) {
    let found: string | null = null;
    for (const n of names) {
      found = which(n);
      if (found) break;
    }
    if (found) {
      const dest = join(binDir, destName);
      await copyFile(found, dest);
      if (!isWin) await chmod(dest, 0o755);
      console.log(`Staged ${destName} <- ${found}`);
    } else {
      console.warn(`WARN: Could not find ${names.join('/')} on PATH (optional during local dev)`);
    }
  }

  // Locate local PostgreSQL 17 installation (Homebrew on macOS, /usr/lib/postgresql/17 on Debian/Ubuntu, PG_HOME env).
  const pgCandidates = [
    process.env.MUSE_SYSTEM_PG_ROOT,
    '/opt/homebrew/opt/postgresql@17',
    '/usr/local/opt/postgresql@17',
    '/usr/lib/postgresql/17',
    'C:\\Program Files\\PostgreSQL\\17',
  ].filter((p): p is string => Boolean(p));

  const pgRoot = pgCandidates.find((p) => existsSync(join(p, 'bin', isWin ? 'postgres.exe' : 'postgres')));
  if (pgRoot) {
    const destPg = join(outDir, 'postgres');
    await rm(destPg, { recursive: true, force: true });
    await mkdir(destPg, { recursive: true });
    for (const sub of ['bin', 'lib', 'share']) {
      const src = join(pgRoot, sub);
      if (existsSync(src)) await cp(src, join(destPg, sub), { recursive: true });
    }
    await trimPostgresDir(destPg);
    console.log(`Staged trimmed PostgreSQL 17 <- ${pgRoot}`);
  } else {
    console.warn('WARN: No local PostgreSQL 17 root found. Set MUSE_SYSTEM_PG_ROOT or run without --from-system.');
  }
}

async function writeNotices(outDir: string, versions: Record<string, string>) {
  const notices = `Muse 360 Desktop — Third-Party Bundled Software Notices
======================================================

Muse 360 bundles the following standalone command-line runtimes and tools as
separate child executables:

1. Node.js ${versions.node}
   License: MIT License — https://github.com/nodejs/node/blob/main/LICENSE

2. PostgreSQL ${versions.postgres} (with pg_trgm, pg_dump, pg_restore)
   License: PostgreSQL License — https://www.postgresql.org/about/licence/

3. FFmpeg / FFprobe ${versions.ffmpeg} (LGPL build)
   License: GNU Lesser General Public License (LGPL) v2.1+
   Source & build scripts: https://ffmpeg.org/download.html

4. Chromaprint / fpcalc ${versions.chromaprint}
   License: LGPL-2.1+ / MIT — https://github.com/acoustid/chromaprint/blob/master/LICENSE.md

5. 7-Zip Console (${versions.sevenZip})
   License: GNU LGPL — https://www.7-zip.org/license.txt

6. Electron & Chromium
   License: MIT / BSD-3-Clause — https://www.electronjs.org/
`;
  await writeFile(join(outDir, 'THIRD_PARTY_NOTICES.txt'), notices, 'utf8');
}

async function main() {
  const target = argValue('--target') ?? `${process.platform}-${process.arch}`;
  const outDir = resolve(argValue('--out') ?? join(ROOT, 'apps', 'desktop', 'resources'));
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as Manifest;

  await mkdir(join(outDir, 'bin'), { recursive: true });

  if (hasFlag('--from-system')) {
    await stageFromSystem(outDir);
    await writeNotices(outDir, manifest.versions);
    return;
  }

  const spec = manifest.targets[target];
  if (!spec) {
    throw new Error(`Unsupported target "${target}". Valid targets: ${Object.keys(manifest.targets).join(', ')}`);
  }

  const isWinTarget = target.startsWith('win32-');

  for (const [toolName, entry] of Object.entries(spec)) {
    const envOverride = process.env[`MUSE_${toolName.toUpperCase()}_ARCHIVE_URL`];
    const url = envOverride || entry.url;
    const urlHash = createHash('sha256').update(url).digest('hex').slice(0, 12);
    const fileName = basename(new URL(url).pathname);
    const cacheFile = join(CACHE_ROOT, target, `${toolName}-${urlHash}-${fileName}`);
    const staging = join(CACHE_ROOT, target, `_stage-${toolName}`);

    try {
      await downloadCached(url, cacheFile, envOverride ? undefined : entry.sha256);
    } catch (err) {
      if (entry.optional) {
        console.warn(`WARN: Optional tool ${toolName} skipped (${(err as Error).message})`);
        continue;
      }
      throw err;
    }

    if (entry.archive === 'raw' && entry.toFile) {
      const dest = join(outDir, entry.toFile);
      await mkdir(dirname(dest), { recursive: true });
      await copyFile(cacheFile, dest);
      if (!isWinTarget) await chmod(dest, 0o755);
      console.log(`Staged ${toolName} -> ${dest}`);
      continue;
    }

    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    extractArchive(cacheFile, entry.archive, staging);

    if (entry.archive === 'zonky-jar' && entry.toDir) {
      // Zonky JAR contains a single .txz archive of the PostgreSQL directory tree.
      const entries = await readdir(staging);
      const txz = entries.find((f) => f.endsWith('.txz') || f.endsWith('.tar.xz'));
      if (!txz) throw new Error(`No .txz payload found inside ${cacheFile}`);
      const pgDest = join(outDir, entry.toDir);
      await rm(pgDest, { recursive: true, force: true });
      await mkdir(pgDest, { recursive: true });
      execFileSync('tar', ['-xf', join(staging, txz), '-C', pgDest], { stdio: 'inherit' });
      await trimPostgresDir(pgDest);
      console.log(`Staged trimmed PostgreSQL 17 -> ${pgDest}`);
    } else if (entry.extract?.length) {
      for (const item of entry.extract) {
        const src = join(staging, item.from);
        const dest = join(outDir, item.to);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(src, dest);
        if (item.executable && !isWinTarget) await chmod(dest, 0o755);
        console.log(`Staged ${toolName} -> ${dest}`);
      }
    } else if (entry.findBinary || entry.findBinaries?.length) {
      const wanted = new Set(entry.findBinaries ?? [entry.findBinary!]);
      const found = await findFilesByName(staging, wanted);
      for (const [name, src] of found) {
        const dest = join(outDir, 'bin', name);
        await copyFile(src, dest);
        if (!isWinTarget) await chmod(dest, 0o755);
        console.log(`Staged ${name} -> ${dest}`);
      }
    }

    await rm(staging, { recursive: true, force: true });
  }

  await writeNotices(outDir, manifest.versions);
  const binFiles = await readdir(join(outDir, 'bin'));
  const sizes = await Promise.all(binFiles.map(async (f) => `${f} (${((await stat(join(outDir, 'bin', f))).size / 1e6).toFixed(1)} MB)`));
  console.log(`Desktop resources ready in ${outDir}: ${sizes.join(', ')}`);
}

await main();
