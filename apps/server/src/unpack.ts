// Automatic archive unpacker for scene downloads (.zip built-in via Node zlib; .rar / .7z via unrar / 7z / bsdtar).
// Extracts safely into an isolated staging directory with strict zip-slip & byte caps, cleaned up after import.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';

const execFileP = promisify(execFile);

const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MB cap for in-memory built-in zip fallback
const ARCHIVE_RE = /\.(rar|zip|7z)$/i;
const MULTIPART_RAR_SKIP = /\.part(?!0*1\.rar$)\d+\.rar$/i;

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

/** Pure-Node built-in ZIP extractor (Store + Deflate) with zip-slip protection. */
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
  let extracted = 0;
  let pos = cdOffset;
  for (let n = 0; n < totalEntries && pos + 46 <= cdOffset + cdSize; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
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
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, out);
    extracted++;
  }
  return extracted;
}

async function tryExternalExtract(archivePath: string, destDir: string): Promise<boolean> {
  const ext = extname(archivePath).toLowerCase();
  const attempts: [string, string[]][] = ext === '.rar'
    ? [
        ['unrar', ['x', '-o+', '-y', archivePath, `${destDir}${sep}`]],
        ['7z', ['x', '-y', `-o${destDir}`, archivePath]],
        ['bsdtar', ['-xf', archivePath, '-C', destDir]],
      ]
    : ext === '.7z'
      ? [
          ['7z', ['x', '-y', `-o${destDir}`, archivePath]],
          ['bsdtar', ['-xf', archivePath, '-C', destDir]],
        ]
      : [
          ['unzip', ['-o', '-q', archivePath, '-d', destDir]],
          ['7z', ['x', '-y', `-o${destDir}`, archivePath]],
        ];

  for (const [bin, args] of attempts) {
    try {
      await execFileP(bin, args, { timeout: 10 * 60_000, maxBuffer: 4 * 1024 * 1024 });
      return true;
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Unpacks archives found under `downloadPath` into a temporary staging folder and returns its path plus a cleanup callback.
 * Returns null if no archives are present or extraction yielded no files.
 */
export async function unpackDownloadArchives(downloadPath: string): Promise<{ stagingDir: string; archives: number; cleanup: () => Promise<void> } | null> {
  const archives = await findArchives(downloadPath);
  if (!archives.length) return null;

  const st = await stat(downloadPath).catch(() => null);
  const parentDir = st?.isDirectory() ? downloadPath : dirname(downloadPath);
  const stagingDir = join(parentDir, `.muse-unpack-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  const cleanup = async () => { await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined); };

  let unpacked = 0;
  for (const archive of archives) {
    const ext = extname(archive).toLowerCase();
    try {
      const ok = await tryExternalExtract(archive, stagingDir);
      if (ok) {
        unpacked++;
      } else if (ext === '.zip') {
        const count = await extractZipBuiltin(archive, stagingDir);
        if (count > 0) unpacked++;
      }
    } catch {
      // Try remaining archives if one fails
    }
  }

  if (unpacked === 0) {
    await cleanup();
    return null;
  }
  return { stagingDir, archives: unpacked, cleanup };
}
