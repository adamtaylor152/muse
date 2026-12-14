// Automatic archive unpacker for scene downloads (.zip built-in via Node zlib; .rar / .7z via unrar / 7z / bsdtar).
// Extracts safely into an isolated staging directory with strict zip-slip, symlink, CRC-32, and byte caps, cleaned up after import.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, chmod, constants as fsConstants, lstat, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { resolve7zCandidates, resolveBin } from './bins.ts';

const MAX_ZIP_ARCHIVE_BYTES = 512 * 1024 * 1024; // 512 MB cap before reading ZIP into memory
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024; // 256 MB cap for in-memory built-in zip extractor
const MAX_ZIP_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB cumulative cap across built-in ZIP entries (zip-bomb protection)
const MAX_EXTERNAL_TOTAL_BYTES = 25 * 1024 * 1024 * 1024; // 25 GB cumulative cap for external extractors (handles 4K remux RAR sets, blocks TB bombs)
const ARCHIVE_RE = /\.(rar|zip|7z)$/i;
const MULTIPART_RAR_SKIP = /\.part(?!0*1\.rar$)\d+\.rar$/i;
const SUBTITLE_DIR_RE = /^(subs?|subtitles?|subpack)$/i;
const ENCRYPTED_ERR_RE = /wrong password|encrypted|password\s*(?:required|incorrect|missing|needed)|can not open encrypted|need(?:s)?\s+a?\s*password/i;
const CORRUPT_ERR_RE = /crc\s*(?:failed|error|mismatch)|checksum\s*error|data\s*error|unexpected end of archive|headers?\s*error|corrupt|is not archive|bad archive/i;
const STALE_UNPACK_MS = 60 * 60_000;

async function isWritableDir(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks a writable staging base outside the download folder so read-only / seeding mounts
 * never fail or get polluted: MUSE_UNPACK_DIR -> CACHE_DIR/unpack -> /cache/unpack -> os.tmpdir()/muse-unpack -> parentDir.
 */
async function resolveStagingBase(parentDir: string): Promise<string> {
  const candidates: string[] = [];
  if (process.env.MUSE_UNPACK_DIR?.trim()) candidates.push(process.env.MUSE_UNPACK_DIR.trim());
  if (process.env.MUSE_CACHE_DIR?.trim()) candidates.push(join(process.env.MUSE_CACHE_DIR.trim(), 'unpack'));
  if (process.env.CACHE_DIR?.trim()) candidates.push(join(process.env.CACHE_DIR.trim(), 'unpack'));
  candidates.push('/cache/unpack');
  candidates.push(join(tmpdir(), 'muse-unpack'));
  for (const dir of candidates) {
    if (await isWritableDir(dir)) return dir;
  }
  return parentDir;
}

/** Runs an external CLI with stdin closed (`ignore`) so interactive password prompts fail immediately instead of hanging. */
function runBin(bin: string, args: string[], timeoutMs = 10 * 60_000, maxBuffer = 4 * 1024 * 1024): Promise<{ stdout: string; stderr: string; truncated: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) rejectPromise(err);
      else resolvePromise({ stdout, stderr, truncated });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(Object.assign(new Error(`${bin} timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (stdout.length + text.length > maxBuffer) {
        truncated = true;
        if (stdout.length < maxBuffer) stdout += text.slice(0, maxBuffer - stdout.length);
      } else {
        stdout += text;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString('utf8').slice(0, maxBuffer - stderr.length);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish();
      else {
        const detail = (stderr.trim() || stdout.trim()).slice(0, 300);
        finish(Object.assign(new Error(`${bin} exited with code ${code}: ${detail}`), { exitCode: code, stdout, stderr }));
      }
    });
  });
}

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

/** Removes any symbolic links extracted by external tools and sets 0o755/0o644 permissions so media servers and Unraid shares can always read extracted files. */
async function sanitizeExtractedTree(dir: string): Promise<void> {
  await chmod(dir, 0o755).catch(() => undefined);
  const entries = await readdir(dir).catch(() => []);
  for (const name of entries) {
    const full = join(dir, name);
    const st = await lstat(full).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      await unlink(full).catch(() => undefined);
    } else if (st.isDirectory()) {
      await sanitizeExtractedTree(full);
    } else if (st.isFile()) {
      await chmod(full, 0o644).catch(() => undefined);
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

/** Finds archive files inside `Subs/` or `Subtitles/` subdirectories so packed scene subtitles are extracted even when video is already unpacked. */
export async function findSubtitleArchives(root: string): Promise<string[]> {
  const s = await stat(root).catch(() => null);
  if (!s || !s.isDirectory()) return [];
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !SUBTITLE_DIR_RE.test(e.name)) continue;
    out.push(...(await findArchives(join(root, e.name))));
  }
  return out.sort();
}

/** Pure-Node built-in ZIP extractor (Store + Deflate) with zip-slip, symlink, encryption, length, zip-bomb, and CRC-32 verification. */
async function extractZipBuiltin(archivePath: string, destDir: string): Promise<number> {
  const archiveStat = await stat(archivePath);
  if (archiveStat.size > MAX_ZIP_ARCHIVE_BYTES) {
    throw Object.assign(new Error(`ZIP archive exceeds built-in ${Math.round(MAX_ZIP_ARCHIVE_BYTES / (1024 * 1024))} MB limit`), { code: 'ZIP_ENTRY_TOO_LARGE' });
  }
  const buf = await readFile(archivePath);
  if (buf.length < 22) return 0;
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Object.assign(new Error('Invalid or corrupt ZIP archive'), { code: 'ARCHIVE_CORRUPT' });

  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 sentinels require external 64-bit extractors rather than misreading 32-bit offsets/sizes.
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw Object.assign(new Error('ZIP64 archive requires external extractor'), { code: 'ZIP_ENTRY_TOO_LARGE' });
  }
  if (cdOffset + cdSize > buf.length) throw Object.assign(new Error('Corrupt ZIP central directory'), { code: 'ARCHIVE_CORRUPT' });

  const resolvedDest = resolve(destDir);
  const realDest = await realpath(resolvedDest);
  let extracted = 0;
  let totalExtractedBytes = 0;
  let pos = cdOffset;
  for (let n = 0; n < totalEntries && pos + 46 <= cdOffset + cdSize; n++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const extAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw Object.assign(new Error('ZIP64 entry requires external extractor'), { code: 'ZIP_ENTRY_TOO_LARGE' });
    }
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    // Bit 0 of general purpose bit flag signals password-encrypted ZIP entry.
    if ((flags & 0x0001) !== 0) {
      throw Object.assign(new Error(`Archive is password-protected (${basename(archivePath)})`), { code: 'ARCHIVE_ENCRYPTED' });
    }
    // Skip Unix symlink entries (S_IFLNK = 0120000 in upper 16 bits of external attributes).
    if (((extAttr >>> 16) & 0o170000) === 0o120000) continue;
    if (method !== 0 && method !== 8) continue;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
      throw Object.assign(new Error(`ZIP entry ${name} exceeds built-in 256 MB limit`), { code: 'ZIP_ENTRY_TOO_LARGE' });
    }
    if (totalExtractedBytes + uncompSize > MAX_ZIP_TOTAL_BYTES) {
      throw Object.assign(new Error('ZIP archive exceeds maximum cumulative extracted size'), { code: 'ARCHIVE_UNSAFE' });
    }

    const target = resolve(resolvedDest, name);
    if (!target.startsWith(resolvedDest + sep)) continue; // block zip-slip and "." directory overwrite

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) {
      throw Object.assign(new Error(`Corrupt ZIP entry ${name}: truncated data`), { code: 'ARCHIVE_CORRUPT' });
    }
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let out: Buffer;
    try {
      out = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
    } catch {
      throw Object.assign(new Error(`Corrupt ZIP entry ${name}: deflate failed`), { code: 'ARCHIVE_CORRUPT' });
    }
    if (out.length !== uncompSize) {
      throw Object.assign(new Error(`Corrupt ZIP entry ${name}: expected ${uncompSize} bytes, got ${out.length}`), { code: 'ARCHIVE_CORRUPT' });
    }
    totalExtractedBytes += out.length;
    if (totalExtractedBytes > MAX_ZIP_TOTAL_BYTES) {
      throw Object.assign(new Error('ZIP archive exceeds maximum cumulative extracted size'), { code: 'ARCHIVE_UNSAFE' });
    }
    if ((crc32(out) >>> 0) !== expectedCrc) {
      throw Object.assign(new Error(`Corrupt ZIP entry ${name}: CRC-32 mismatch`), { code: 'ARCHIVE_CORRUPT' });
    }
    const targetDir = dirname(target);
    await mkdir(targetDir, { recursive: true });
    const realParent = await realpath(targetDir);
    if (realParent !== realDest && !realParent.startsWith(realDest + sep)) continue;
    await writeFile(target, out, { mode: 0o644 });
    extracted++;
  }
  return extracted;
}

function isUnsafeArchivePath(entryPath: string): boolean {
  const p = entryPath.trim();
  if (!p) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return true;
  if (/^[a-zA-Z]:/.test(p)) return true; // Windows drive-letter absolute path
  if (/(^|[\\/])\.\.([\\/]|$)/.test(p)) return true;
  return false;
}

/** Pre-inspects an archive with external listing tools to reject path traversal, symlinks, or oversized zip bombs before extraction. Fails closed if no inspector succeeds. */
async function preflightExternalArchive(archivePath: string): Promise<{ unsafe: boolean; missingAllTools?: boolean; encrypted?: boolean; corrupt?: boolean; reason?: string }> {
  const ext = extname(archivePath).toLowerCase();
  const sevenZ = resolve7zCandidates();
  let attempted = 0;
  let missingCount = 0;
  let sawEncrypted = false;
  let sawCorrupt = false;
  let lastError: string | undefined;

  for (const bin of sevenZ) {
    attempted++;
    try {
      const { stdout, truncated } = await runBin(bin, ['l', '-slt', '-p-', archivePath], 30_000, 8 * 1024 * 1024);
      if (truncated) return { unsafe: true, reason: 'Archive listing exceeded safe inspection limit' };
      let totalSize = 0;
      for (const block of stdout.split(/\r?\n\r?\n+/)) {
        const pathMatch = /^Path\s*=\s*(.+)$/m.exec(block);
        if (!pathMatch) continue;
        const entryPath = pathMatch[1]!.trim();
        if (entryPath === archivePath) continue;
        if (isUnsafeArchivePath(entryPath)) {
          return { unsafe: true, reason: `Blocked path traversal entry: ${entryPath}` };
        }
        const modeMatch = /^Mode\s*=\s*(.+)$/m.exec(block);
        const attrMatch = /^Attributes\s*=\s*(.+)$/m.exec(block);
        const symMatch = /^Symbolic Link\s*=\s*(.+)$/m.exec(block);
        const hardMatch = /^Hard Link\s*=\s*(.+)$/m.exec(block);
        const attrs = attrMatch?.[1] ?? '';
        const hasLinkAttr = /(?:^|\s)l[rwxstST-]{9}/.test(attrs) || /(?:^|[\s.])L(?:$|[\s._])/.test(attrs);
        if (symMatch || hardMatch || modeMatch?.[1]?.trim().startsWith('l') || hasLinkAttr) {
          return { unsafe: true, reason: `Blocked link entry: ${entryPath}` };
        }
        const sizeMatch = /^Size\s*=\s*(\d+)$/m.exec(block);
        if (sizeMatch) {
          totalSize += Number(sizeMatch[1]);
          if (totalSize > MAX_EXTERNAL_TOTAL_BYTES) {
            return { unsafe: true, reason: 'Archive exceeds maximum safe uncompressed size' };
          }
        }
      }
      return { unsafe: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
      if (e.code === 'ENOENT') { missingCount++; continue; }
      const combined = `${e.message ?? ''} ${e.stderr ?? ''} ${e.stdout ?? ''}`;
      lastError = e.message;
      if (ENCRYPTED_ERR_RE.test(combined)) sawEncrypted = true;
      else if (CORRUPT_ERR_RE.test(combined)) sawCorrupt = true;
    }
  }

  // Fallback preflight for .rar via `unrar lt -p-`
  if (ext === '.rar') {
    const unrar = resolveBin('unrar');
    attempted++;
    try {
      const { stdout, truncated } = await runBin(unrar, ['lt', '-p-', archivePath], 30_000, 8 * 1024 * 1024);
      if (truncated) return { unsafe: true, reason: 'Archive listing exceeded safe inspection limit' };
      let totalSize = 0;
      for (const block of stdout.split(/\r?\n\r?\n+/)) {
        const nameMatch = /^\s*Name:\s*(.+)$/m.exec(block);
        if (!nameMatch) continue;
        const entryPath = nameMatch[1]!.trim();
        if (isUnsafeArchivePath(entryPath)) {
          return { unsafe: true, reason: `Blocked path traversal entry: ${entryPath}` };
        }
        const typeMatch = /^\s*Type:\s*(.+)$/m.exec(block);
        if (typeMatch && /symlink|link/i.test(typeMatch[1]!)) {
          return { unsafe: true, reason: `Blocked symlink entry: ${entryPath}` };
        }
        const sizeMatch = /^\s*Size:\s*(\d+)/m.exec(block);
        if (sizeMatch) {
          totalSize += Number(sizeMatch[1]);
          if (totalSize > MAX_EXTERNAL_TOTAL_BYTES) {
            return { unsafe: true, reason: 'Archive exceeds maximum safe uncompressed size' };
          }
        }
      }
      return { unsafe: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
      if (e.code === 'ENOENT') missingCount++;
      else {
        const combined = `${e.message ?? ''} ${e.stderr ?? ''} ${e.stdout ?? ''}`;
        lastError = e.message;
        if (ENCRYPTED_ERR_RE.test(combined)) sawEncrypted = true;
        else if (CORRUPT_ERR_RE.test(combined)) sawCorrupt = true;
      }
    }
  }

  // Fallback preflight for .zip via `unzip -Z -1` (or `unzip -l`)
  if (ext === '.zip') {
    const unzip = resolveBin('unzip');
    attempted++;
    try {
      const { stdout, truncated } = await runBin(unzip, ['-Z', '-l', archivePath], 30_000, 8 * 1024 * 1024);
      if (truncated) return { unsafe: true, reason: 'Archive listing exceeded safe inspection limit' };
      let totalSize = 0;
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^(?:Archive:|Zip file size:|\d+\s+files?,)/i.test(line)) continue;
        const m = /^([dl\-][rwxstST\-]{9}|[-a-zA-Z]{7})\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
        if (!m) {
          return { unsafe: true, reason: 'Unrecognized unzip preflight listing line' };
        }
        const [, perms, sizeStr, entryPath] = m;
        if (isUnsafeArchivePath(entryPath!)) {
          return { unsafe: true, reason: `Blocked path traversal entry: ${entryPath}` };
        }
        if (perms!.startsWith('l')) {
          return { unsafe: true, reason: `Blocked symlink entry: ${entryPath}` };
        }
        totalSize += Number(sizeStr);
        if (totalSize > MAX_EXTERNAL_TOTAL_BYTES) {
          return { unsafe: true, reason: 'Archive exceeds maximum safe uncompressed size' };
        }
      }
      return { unsafe: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
      if (e.code === 'ENOENT') missingCount++;
      else {
        const combined = `${e.message ?? ''} ${e.stderr ?? ''} ${e.stdout ?? ''}`;
        lastError = e.message;
        if (ENCRYPTED_ERR_RE.test(combined)) sawEncrypted = true;
        else if (CORRUPT_ERR_RE.test(combined)) sawCorrupt = true;
      }
    }
  }

  // Final fallback preflight via `bsdtar -tvf`
  const bsdtar = resolveBin('bsdtar');
  attempted++;
  try {
    const { stdout, truncated } = await runBin(bsdtar, ['-tvf', archivePath], 30_000, 8 * 1024 * 1024);
    if (truncated) return { unsafe: true, reason: 'Archive listing exceeded safe inspection limit' };
    let totalSize = 0;
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('l') || trimmed.startsWith('h')) {
        return { unsafe: true, reason: `Blocked link entry in archive` };
      }
      const m = /^\S+\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(trimmed);
      if (!m) {
        return { unsafe: true, reason: 'Unrecognized bsdtar preflight listing line' };
      }
      const [, sizeStr, entryPath] = m;
      if (isUnsafeArchivePath(entryPath!)) {
        return { unsafe: true, reason: `Blocked path traversal entry: ${entryPath}` };
      }
      totalSize += Number(sizeStr);
      if (totalSize > MAX_EXTERNAL_TOTAL_BYTES) {
        return { unsafe: true, reason: 'Archive exceeds maximum safe uncompressed size' };
      }
    }
    return { unsafe: false };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (e.code === 'ENOENT') missingCount++;
    else {
      const combined = `${e.message ?? ''} ${e.stderr ?? ''} ${e.stdout ?? ''}`;
      lastError = e.message;
      if (ENCRYPTED_ERR_RE.test(combined)) sawEncrypted = true;
      else if (CORRUPT_ERR_RE.test(combined)) sawCorrupt = true;
    }
  }

  // Fail closed: never extract an archive that no preflight inspector could verify.
  if (missingCount === attempted) {
    return { unsafe: true, missingAllTools: true, reason: 'No archive inspection tool available' };
  }
  return {
    unsafe: true,
    encrypted: sawEncrypted,
    corrupt: sawCorrupt,
    reason: sawEncrypted
      ? 'Archive is password-protected'
      : sawCorrupt
        ? 'Archive failed integrity inspection'
        : (lastError || 'Archive could not be preflight-verified'),
  };
}

async function tryExternalExtract(archivePath: string, destDir: string): Promise<{ ok: boolean; missingAllTools: boolean; rejected?: boolean; encrypted?: boolean; corrupt?: boolean; error?: string }> {
  const pre = await preflightExternalArchive(archivePath);
  if (pre.unsafe) {
    return {
      ok: false,
      missingAllTools: Boolean(pre.missingAllTools),
      rejected: !pre.missingAllTools && !pre.encrypted && !pre.corrupt,
      encrypted: pre.encrypted,
      corrupt: pre.corrupt,
      error: pre.reason,
    };
  }

  const ext = extname(archivePath).toLowerCase();
  const sevenZ = resolve7zCandidates();
  const unrar = resolveBin('unrar');
  const bsdtar = resolveBin('bsdtar');
  const unzip = resolveBin('unzip');
  // Pass non-interactive password-fail flags (-p- / -P "") and disable unrar symlink extraction (-ol-).
  const sevenZAttempts: [string, string[]][] = sevenZ.map((bin) => [bin, ['x', '-y', '-p-', `-o${destDir}`, archivePath]]);
  const attempts: [string, string[]][] = ext === '.rar'
    ? [
        [unrar, ['x', '-o+', '-y', '-p-', '-ol-', archivePath, `${destDir}${sep}`]],
        ...sevenZAttempts,
        [bsdtar, ['-xf', archivePath, '-C', destDir]],
      ]
    : ext === '.7z'
      ? [
          ...sevenZAttempts,
          [bsdtar, ['-xf', archivePath, '-C', destDir]],
        ]
      : [
          [unzip, ['-o', '-q', '-P', '', archivePath, '-d', destDir]],
          ...sevenZAttempts,
        ];

  let missingCount = 0;
  let sawEncrypted = false;
  let sawCorrupt = false;
  let lastError: string | undefined;
  for (const [bin, args] of attempts) {
    await removeTree(destDir);
    await mkdir(destDir, { recursive: true });
    try {
      await runBin(bin, args, 10 * 60_000, 4 * 1024 * 1024);
      await sanitizeExtractedTree(destDir);
      return { ok: true, missingAllTools: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
      if (e.code === 'ENOENT') {
        missingCount++;
      } else {
        const combined = `${e.message ?? ''} ${e.stderr ?? ''} ${e.stdout ?? ''}`;
        lastError = e.message;
        if (ENCRYPTED_ERR_RE.test(combined)) sawEncrypted = true;
        else if (CORRUPT_ERR_RE.test(combined)) sawCorrupt = true;
      }
      await removeTree(destDir);
    }
  }
  return { ok: false, missingAllTools: missingCount === attempts.length, encrypted: sawEncrypted, corrupt: sawCorrupt, error: lastError };
}

/**
 * Unpacks archives found under `downloadPath` (or an explicit `archiveList`) into a writable staging folder
 * outside read-only download mounts and returns its path plus a cleanup callback.
 * Throws structured error codes: `ARCHIVE_ENCRYPTED`, `ARCHIVE_CORRUPT`, or `MISSING_UNPACK_TOOL`.
 */
export async function unpackDownloadArchives(
  downloadPath: string,
  archiveList?: string[],
): Promise<{ stagingDir: string; archives: number; cleanup: () => Promise<void> } | null> {
  const archives = archiveList ?? await findArchives(downloadPath);
  if (!archives.length) return null;

  const st = await stat(downloadPath).catch(() => null);
  const parentDir = st?.isDirectory() ? downloadPath : dirname(downloadPath);
  const stagingBase = await resolveStagingBase(parentDir);
  await sweepStaleStaging(stagingBase);
  if (stagingBase !== parentDir) await sweepStaleStaging(parentDir).catch(() => undefined);

  const stagingDir = join(stagingBase, `.muse-unpack-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  const cleanup = async () => { await removeTree(stagingDir); };

  let unpacked = 0;
  let sawMissingNonZipTool = false;
  let sawEncrypted: string | null = null;
  let sawCorrupt: string | null = null;
  let sawRejected: string | null = null;
  for (let i = 0; i < archives.length; i++) {
    const archive = archives[i]!;
    const ext = extname(archive).toLowerCase();
    const archiveDest = join(stagingDir, String(i));
    try {
      if (ext === '.zip') {
        const archiveStat = await stat(archive).catch(() => null);
        // Prefer the built-in ZIP extractor for archives <= 512 MB so zip-bomb, CRC-32, encryption, symlink, and zip-slip guards always run first.
        if (archiveStat && archiveStat.size <= MAX_ZIP_ARCHIVE_BYTES) {
          await mkdir(archiveDest, { recursive: true });
          try {
            const count = await extractZipBuiltin(archive, archiveDest);
            if (count > 0) {
              unpacked++;
              continue;
            }
            await removeTree(archiveDest);
          } catch (err) {
            await removeTree(archiveDest);
            const code = (err as { code?: string }).code;
            const msg = err instanceof Error ? err.message : '';
            if (code === 'ARCHIVE_ENCRYPTED') {
              sawEncrypted = msg || `Archive is password-protected (${basename(archive)})`;
              continue;
            }
            if (code === 'ARCHIVE_CORRUPT') {
              sawCorrupt = msg || `Archive is corrupt (${basename(archive)})`;
              continue;
            }
            if (code === 'ARCHIVE_UNSAFE' || (/exceeds maximum/i.test(msg) && code !== 'ZIP_ENTRY_TOO_LARGE')) {
              sawRejected = msg || `Archive rejected by safety limit (${basename(archive)})`;
              continue;
            }
            // ZIP_ENTRY_TOO_LARGE or unsupported method -> fall through to external unzip/7z.
          }
        }
      }
      const extRes = await tryExternalExtract(archive, archiveDest);
      if (extRes.ok) {
        unpacked++;
      } else {
        if (extRes.encrypted) sawEncrypted = `Archive is password-protected (${basename(archive)})`;
        else if (extRes.corrupt) sawCorrupt = `Archive failed CRC/integrity check (${basename(archive)})`;
        else if (extRes.rejected) sawRejected = extRes.error || `Archive rejected by safety preflight (${basename(archive)})`;
        else if (extRes.missingAllTools) sawMissingNonZipTool = true;
        await removeTree(archiveDest);
      }
    } catch {
      await removeTree(archiveDest);
    }
  }

  if (unpacked === 0) {
    await cleanup();
    if (sawEncrypted) {
      throw Object.assign(new Error(sawEncrypted), { code: 'ARCHIVE_ENCRYPTED' });
    }
    if (sawCorrupt) {
      throw Object.assign(new Error(sawCorrupt), { code: 'ARCHIVE_CORRUPT' });
    }
    if (sawRejected) {
      throw Object.assign(new Error(sawRejected), { code: 'ARCHIVE_UNSAFE' });
    }
    if (sawMissingNonZipTool) {
      throw Object.assign(new Error('Archive contains .rar or .7z files, but no extractor (7z, unrar, or bsdtar) is installed'), { code: 'MISSING_UNPACK_TOOL' });
    }
    return null;
  }
  return { stagingDir, archives: unpacked, cleanup };
}
