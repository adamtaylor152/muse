// Automatic archive unpacker for scene downloads (.zip built-in via Node zlib; .rar / .7z via unrar / 7z / bsdtar).
// Extracts safely into an isolated staging directory with strict zip-slip, symlink, CRC-32, and byte caps, cleaned up after import.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';
import { resolve7zCandidates, resolveBin } from './bins.ts';

const execFileP = promisify(execFile);

const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MB cap for in-memory built-in zip fallback
const ARCHIVE_RE = /\.(rar|zip|7z)$/i;
const MULTIPART_RAR_SKIP = /\.part(?!0*1\.rar$)\d+\.rar$/i;
const STALE_UNPACK_MS = 60 * 60_000;

/** Recursively chmods directories to 0o700 so mode-000 archive directories can always be inspected or removed cleanly. */
async function ensureWritableTree(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = join(dir, e.name);
    const st = await lstat(full).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) {
      await ensureWritableTree(full);
    }
  }
}

/** Removes any symbolic links extracted by external tools and restores directory/file permissions so traversal, import, and cleanup never fail. */
async function sanitizeExtractedTree(dir: string): Promise<void> {
  await chmod(dir, 0o700).catch(() => undefined);
  const entries = await readdir(dir).catch(() => []);
  for (const name of entries) {
    const full = join(dir, name);
    const st = await lstat(full).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      await unlink(full).catch(() => undefined);
    } else if (st.isDirectory()) {
      await sanitizeExtractedTree(full);
    } else if (st.isFile() && (st.mode & 0o400) === 0) {
      await chmod(full, 0o600).catch(() => undefined);
    }
  }
}

async function removeTree(dir: string): Promise<void> {
  await ensureWritableTree(dir).catch(() => undefined);
  await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

/** Sweeps stale `.muse-unpack-*` staging folders left behind by crashed processes. */
async function sweepStaleStaging(parentDir: string): Promise<void> {
  const cutoff = Date.now() - STALE_UNPACK_MS;
  const entries = await readdir(parentDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('.muse-unpack-')) continue;
    const full = join(parentDir, e.name);
    const st = await lstat(full).catch(() => null);
    if (st && st.mtimeMs < cutoff) await removeTree(full);
  }
}

/** Recursively finds primary archive files in a download path, ignoring secondary multi-part RAR volumes (part02.rar+). */
export async function findArchives(root: string): Promise<string[]> {
  const s = await stat(root).catch(() => null);
  if (!s) return [];
  if (s.isFile()) return ARCHIVE_RE.test(root) && !MULTIPART_RAR_SKIP.test(root) ? [root] : [];
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 4) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.name.startsWith('.muse-unpack-')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && ARCHIVE_RE.test(e.name) && !MULTIPART_RAR_SKIP.test(e.name)) out.push(full);
    }
  };
  await walk(root, 0);
  return out.sort();
}

/** Pure-Node built-in ZIP extractor (Store + Deflate) with zip-slip, symlink, length, and CRC-32 verification. */
async function extractZipBuiltin(archivePath: string, destDir: string): Promise<number> {
  const buf = await readFile(archivePath);
  if (buf.length < 22) return 0;
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Invalid ZIP archive');

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('Corrupt ZIP central directory');

  const resolvedDest = resolve(destDir);
  const realDest = await realpath(resolvedDest);
  let extracted = 0;
  let pos = cdOffset;
  for (let n = 0; n < totalEntries && pos + 46 <= cdOffset + cdSize; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    // Skip Unix symlink entries (S_IFLNK = 0120000 in upper 16 bits of external attributes).
    if (((extAttr >>> 16) & 0o170000) === 0o120000) continue;
    if (method !== 0 && method !== 8) continue;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) continue;

    const target = resolve(resolvedDest, name);
    if (target !== resolvedDest && !target.startsWith(resolvedDest + sep)) continue; // block zip-slip

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) continue;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const out = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    if (out.length !== uncompSize) {
      throw new Error(`Corrupt ZIP entry ${name}: expected ${uncompSize} bytes, got ${out.length}`);
    }
    if ((crc32(out) >>> 0) !== expectedCrc) {
      throw new Error(`Corrupt ZIP entry ${name}: CRC-32 mismatch`);
    }
    const targetDir = dirname(target);
    await mkdir(targetDir, { recursive: true });
    const realParent = await realpath(targetDir);
    if (realParent !== realDest && !realParent.startsWith(realDest + sep)) continue;
    await writeFile(target, out);
    extracted++;
  }
  return extracted;
}

async function tryExternalExtract(archivePath: string, destDir: string): Promise<{ ok: boolean; missingAllTools: boolean }> {
  const ext = extname(archivePath).toLowerCase();
  const sevenZ = resolve7zCandidates();
  const unrar = resolveBin('unrar');
  const bsdtar = resolveBin('bsdtar');
  const unzip = resolveBin('unzip');
  const sevenZAttempts: [string, string[]][] = sevenZ.map((bin) => [bin, ['x', '-y', `-o${destDir}`, archivePath]]);
  const attempts: [string, string[]][] = ext === '.rar'
    ? [
        [unrar, ['x', '-o+', '-y', archivePath, `${destDir}${sep}`]],
        ...sevenZAttempts,
        [bsdtar, ['-xf', archivePath, '-C', destDir]],
      ]
    : ext === '.7z'
      ? [
          ...sevenZAttempts,
          [bsdtar, ['-xf', archivePath, '-C', destDir]],
        ]
      : [
          [unzip, ['-o', '-q', archivePath, '-d', destDir]],
          ...sevenZAttempts,
        ];

  let missingCount = 0;
  for (const [bin, args] of attempts) {
    await removeTree(destDir);
    await mkdir(destDir, { recursive: true });
    try {
      await execFileP(bin, args, { timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 });
      await sanitizeExtractedTree(destDir);
      return { ok: true, missingAllTools: false };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') missingCount++;
      await removeTree(destDir);
    }
  }
  return { ok: false, missingAllTools: missingCount === attempts.length };
}

/**
 * Unpacks archives found under `downloadPath` into a temporary staging folder and returns its path plus a cleanup callback.
 * Returns null if no archives are present or extraction yielded no files.
 * Throws an Error with `code = 'MISSING_UNPACK_TOOL'` when `.rar`/`.7z` archives exist but no external extractor is installed.
 */
export async function unpackDownloadArchives(downloadPath: string): Promise<{ stagingDir: string; archives: number; cleanup: () => Promise<void> } | null> {
  const archives = await findArchives(downloadPath);
  if (!archives.length) return null;

  const st = await stat(downloadPath).catch(() => null);
  const parentDir = st?.isDirectory() ? downloadPath : dirname(downloadPath);
  await sweepStaleStaging(parentDir);

  const stagingDir = join(parentDir, `.muse-unpack-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  const cleanup = async () => { await removeTree(stagingDir); };

  let unpacked = 0;
  let sawMissingNonZipTool = false;
  for (let i = 0; i < archives.length; i++) {
    const archive = archives[i]!;
    const ext = extname(archive).toLowerCase();
    const archiveDest = join(stagingDir, String(i));
    try {
      const extRes = await tryExternalExtract(archive, archiveDest);
      if (extRes.ok) {
        unpacked++;
      } else if (ext === '.zip') {
        await removeTree(archiveDest);
        await mkdir(archiveDest, { recursive: true });
        const count = await extractZipBuiltin(archive, archiveDest);
        if (count > 0) unpacked++;
        else await removeTree(archiveDest);
      } else {
        if (extRes.missingAllTools) sawMissingNonZipTool = true;
        await removeTree(archiveDest);
      }
    } catch {
      await removeTree(archiveDest);
    }
  }

  if (unpacked === 0) {
    await cleanup();
    if (sawMissingNonZipTool) {
      throw Object.assign(new Error('Archive contains .rar or .7z files, but no extractor (7z, unrar, or bsdtar) is installed'), { code: 'MISSING_UNPACK_TOOL' });
    }
    return null;
  }
  return { stagingDir, archives: unpacked, cleanup };
}
