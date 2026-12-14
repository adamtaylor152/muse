import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { discoverSidecarSubtitles, mediaFiles } from '../src/acquire.ts';
import { findSubtitleArchives, unpackDownloadArchives } from '../src/unpack.ts';

/** Builds a minimal valid Store-mode ZIP archive in memory (with optional encrypted bit or corrupt CRC). */
function makeZip(filename: string, content: Buffer, opts?: { encrypted?: boolean; badCrc?: boolean }): Buffer {
  const nameBuf = Buffer.from(filename, 'utf8');
  const flags = opts?.encrypted ? 0x0001 : 0x0000;
  const crc = ((crc32(content) >>> 0) ^ (opts?.badCrc ? 0xdeadbeef : 0)) >>> 0;

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(flags, 6);
  lfh.writeUInt16LE(0, 8); // store
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(content.length, 18);
  lfh.writeUInt32LE(content.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(lfh, 30);

  const cdOffset = lfh.length + content.length;
  const cdh = Buffer.alloc(46 + nameBuf.length);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(flags, 8);
  cdh.writeUInt16LE(0, 10);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(content.length, 20);
  cdh.writeUInt32LE(content.length, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  cdh.writeUInt32LE(0, 42);
  nameBuf.copy(cdh, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, content, cdh, eocd]);
}

test('unpackDownloadArchives extracts from a read-only download dir into MUSE_UNPACK_DIR with 0o644 permissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-unpack-ro-'));
  const dlDir = join(root, 'download');
  const stageBase = join(root, 'stage');
  const prevEnv = process.env.MUSE_UNPACK_DIR;
  process.env.MUSE_UNPACK_DIR = stageBase;
  try {
    await mkdir(dlDir, { recursive: true });
    await writeFile(join(dlDir, 'release.zip'), makeZip('Movie.2024.mkv', Buffer.from('fake-mkv-payload')));
    await chmod(dlDir, 0o555);

    const unpacked = await unpackDownloadArchives(dlDir);
    assert.ok(unpacked, 'should unpack archive from read-only folder');
    assert.ok(unpacked!.stagingDir.startsWith(stageBase), 'stagingDir must live in MUSE_UNPACK_DIR, not inside download dir');

    const extractedFile = join(unpacked!.stagingDir, '0', 'Movie.2024.mkv');
    const st = await stat(extractedFile);
    assert.equal(st.mode & 0o777, 0o644, 'extracted file must be world-readable 0o644');
    await unpacked!.cleanup();
  } finally {
    if (prevEnv === undefined) delete process.env.MUSE_UNPACK_DIR;
    else process.env.MUSE_UNPACK_DIR = prevEnv;
    await chmod(dlDir, 0o755).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('unpackDownloadArchives throws ARCHIVE_ENCRYPTED and ARCHIVE_CORRUPT for bad ZIPs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-unpack-err-'));
  const encDir = join(root, 'encrypted');
  const badDir = join(root, 'corrupt');
  const stageBase = join(root, 'stage');
  const prevEnv = process.env.MUSE_UNPACK_DIR;
  process.env.MUSE_UNPACK_DIR = stageBase;
  try {
    await mkdir(encDir, { recursive: true });
    await mkdir(badDir, { recursive: true });
    await writeFile(join(encDir, 'spam.zip'), makeZip('Movie.mkv', Buffer.from('secret'), { encrypted: true }));
    await writeFile(join(badDir, 'broken.zip'), makeZip('Movie.mkv', Buffer.from('broken'), { badCrc: true }));

    await assert.rejects(() => unpackDownloadArchives(encDir), (err: Error & { code?: string }) => err.code === 'ARCHIVE_ENCRYPTED');
    await assert.rejects(() => unpackDownloadArchives(badDir), (err: Error & { code?: string }) => err.code === 'ARCHIVE_CORRUPT');
  } finally {
    if (prevEnv === undefined) delete process.env.MUSE_UNPACK_DIR;
    else process.env.MUSE_UNPACK_DIR = prevEnv;
    await rm(root, { recursive: true, force: true });
  }
});

test('mediaFiles ignores _UNPACK_ directories and .part / .!qB in-progress files; findSubtitleArchives finds Subs/*.zip', async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-mediafiles-'));
  try {
    await mkdir(join(root, '_UNPACK_Movie.2024'), { recursive: true });
    await mkdir(join(root, 'Subs'), { recursive: true });
    await writeFile(join(root, '_UNPACK_Movie.2024', 'Movie.2024.mkv'), Buffer.from('partial'));
    await writeFile(join(root, 'Movie.2024.mkv.!qB'), Buffer.from('partial'));
    await writeFile(join(root, 'Movie.2024.mkv.part'), Buffer.from('partial'));
    await writeFile(join(root, 'Movie.2024.mkv'), Buffer.from('complete'));
    await writeFile(join(root, 'Subs', 'subs.zip'), makeZip('2_English.srt', Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n')));

    const found = await mediaFiles(root);
    assert.deepEqual(found.map((p) => p.split('/').pop()), ['Movie.2024.mkv']);

    const subArchives = await findSubtitleArchives(root);
    assert.equal(subArchives.length, 1);
    assert.ok(subArchives[0]!.endsWith('subs.zip'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('discoverSidecarSubtitles prevents prefix collisions and discovers Subs/ subfolders cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'muse-subs-'));
  const extras = /\.(srt|ass|ssa|vtt|sub|idx)$/i;
  try {
    // 1. Multi-episode folder: S01E01 must NOT grab S01E010's sibling subtitle, and must grab its own Subs/<stem> folder.
    const ep1 = join(root, 'Show.S01E01.mkv');
    const ep10 = join(root, 'Show.S01E010.mkv');
    await writeFile(ep1, 'v1');
    await writeFile(ep10, 'v10');
    await writeFile(join(root, 'Show.S01E01.en.srt'), 'ep1-en');
    await writeFile(join(root, 'Show.S01E010.en.srt'), 'ep10-en');
    await mkdir(join(root, 'Subs', 'Show.S01E01'), { recursive: true });
    await mkdir(join(root, 'Subs', 'Show.S01E010'), { recursive: true });
    await writeFile(join(root, 'Subs', 'Show.S01E01', '2_Spanish_Forced.srt'), 'ep1-es');
    await writeFile(join(root, 'Subs', 'Show.S01E010', '2_French.srt'), 'ep10-fr');

    const ep1Subs = await discoverSidecarSubtitles(ep1, extras, { isSingleVideo: false });
    assert.deepEqual(ep1Subs.map((s) => s.suffix).sort(), ['.en.srt', '.es.forced.srt']);

    // 2. Single-video movie folder: flat Subs/2_English.srt & 3_English_SDH.srt & duplicate English deduplicate cleanly.
    const movieDir = join(root, 'movie');
    await mkdir(join(movieDir, 'Subs'), { recursive: true });
    const movie = join(movieDir, 'Film.2024.1080p.mkv');
    await writeFile(movie, 'film');
    await writeFile(join(movieDir, 'Subs', '2_English.srt'), 'en1');
    await writeFile(join(movieDir, 'Subs', '3_English.srt'), 'en2');
    await writeFile(join(movieDir, 'Subs', '4_English_SDH.srt'), 'en-sdh');

    const movieSubs = await discoverSidecarSubtitles(movie, extras, { isSingleVideo: true });
    assert.deepEqual(movieSubs.map((s) => s.suffix), ['.en.srt', '.en.2.srt', '.en.sdh.srt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
