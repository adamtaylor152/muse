import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { retryDownloadDataDelete } from '../src/acquire.ts';
import { enqueue, runOne, setSetting } from '../src/jobs.ts';
import { seedingRoutes } from '../src/seeding.ts';
import { skip, testDb } from './db.ts';

const exists = (p: string) => stat(p).then(() => true, () => false);

test('rTorrent remove with deleteData deletes only a mapped, unshared, canonical content path and never a library path', { skip }, async () => {
  const { db, drop } = await testDb('rtorrent_delete');
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'muse-rt-delete-')));
  try {
    const download = join(tmp, 'downloads', 'Movie.2024.1080p');
    const library = join(tmp, 'library');
    const libraryMovie = join(library, 'Movie.2024');
    await mkdir(download, { recursive: true });
    await mkdir(libraryMovie, { recursive: true });
    await writeFile(join(download, 'movie.mkv'), 'payload');
    await writeFile(join(libraryMovie, 'movie.mkv'), 'library');
    // Unmapped path that happens to exist on MUSE's side, a payload shared by two torrents, and a symlink escape.
    const unmapped = join(tmp, 'unmapped', 'Other.2024');
    const shared = join(tmp, 'downloads', 'Shared.2024');
    const outside = join(tmp, 'outside', 'Keep.2024');
    for (const d of [unmapped, shared, outside]) {
      await mkdir(d, { recursive: true });
      await writeFile(join(d, 'f.mkv'), 'x');
    }
    await symlink(outside, join(tmp, 'downloads', 'Link.2024'));
    // A mapping whose local folder is itself a symlink into the library.
    await symlink(library, join(tmp, 'alias'));
    // A library folder that is itself a symlink to the storage the download sits in.
    const stored = join(tmp, 'storage', 'Movie.Lib');
    await mkdir(stored, { recursive: true });
    await symlink(join(tmp, 'storage'), join(tmp, 'library2'));
    await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [join(tmp, 'library2')]);
    await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [library]);
    const { rows: [client] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('rTorrent', 'rtorrent', '{"url":"http://rt.test:8000/RPC2"}', true, 'movies') returning id`,
    );
    // rTorrent sees /remote; MUSE sees the same files under tmp.
    await setSetting(db, 'pathMappings', [
      { id: 'm1', clientId: client!.id, remote: '/remote', local: tmp },
      { id: 'm2', clientId: client!.id, remote: '/aliased', local: join(tmp, 'alias') },
    ]);

    const calls: string[] = [];
    const flags = new Map<string, string>(); // d.custom5 per torrent
    const row = (vals: (string | number)[]) =>
      `<value><array><data>${vals.map((v) => (typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`)).join('')}</data></array></value>`;
    const xml = (body: string) => new Response(`<methodResponse><params><param><value>${body}</value></param></params></methodResponse>`, { headers: { 'content-type': 'text/xml' } });
    const fetchStub = (async (_url: string | URL, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const method = /<methodName>([^<]+)<\/methodName>/.exec(body)![1]!;
      if (method === 'd.custom5.set') {
        const [hash, value] = [...body.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]!);
        flags.set(hash!, value!);
        calls.push(`d.custom5.set=${value}`);
      } else {
        calls.push(method);
      }
      if (method === 'd.multicall2') {
        // hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers, hashing, finished, base_path, multi, up, is_meta
        return xml(`<array><data>
          ${row(['AA11', 'Movie.2024.1080p', 7, 7, 0, 1, 1, 1, '/remote/downloads/Movie.2024.1080p', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Movie.2024.1080p', 1, 0, 0])}
          ${row(['BB22', 'Movie.2024', 7, 7, 0, 1, 1, 1, '/remote/library/Movie.2024', 'movies', 2000, '', 0, 0, 0, '/remote/library/Movie.2024', 1, 0, 0])}
          ${row(['CC33', 'Other.2024', 7, 7, 0, 1, 1, 1, unmapped, 'movies', 2000, '', 0, 0, 0, unmapped, 1, 0, 0])}
          ${row(['DD44', 'Shared.2024', 7, 7, 0, 1, 1, 1, '/remote/downloads/Shared.2024', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Shared.2024', 1, 0, 0])}
          ${row(['EE55', 'Shared.2024', 7, 7, 0, 1, 1, 1, '/remote/downloads/Shared.2024', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Shared.2024', 1, 0, 0])}
          ${row(['GG77', 'Movie.2024', 7, 7, 0, 1, 1, 1, '/aliased/Movie.2024', 'movies', 2000, '', 0, 0, 0, '/aliased/Movie.2024', 1, 0, 0])}
          ${row(['HH88', 'Movie.Lib', 7, 7, 0, 1, 1, 1, '/remote/storage/Movie.Lib', 'movies', 2000, '', 0, 0, 0, '/remote/storage/Movie.Lib', 1, 0, 0])}
          ${row(['FF66', 'Link.2024', 7, 7, 0, 1, 1, 1, '/remote/downloads/Link.2024', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Link.2024', 1, 0, 0])}
        </data></array>`);
      }
      return xml('<i4>0</i4>');
    }) as typeof fetch;

    const app = Fastify();
    seedingRoutes(app, { db, fetch: fetchStub });

    const ok = await app.inject({ method: 'DELETE', url: `/api/seeding/torrents/${client!.id}/aa11?deleteData=true` });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.ok(calls.includes('d.erase'));
    assert.equal(await exists(download), false, 'mapped download folder is deleted by MUSE');
    assert.equal((await db.query(`select 1 from job where kind = 'delete-download-data' and status in ('queued', 'running')`)).rowCount, 0, 'no retry left once deleted');

    calls.length = 0;
    const refused = await app.inject({ method: 'DELETE', url: `/api/seeding/torrents/${client!.id}/bb22?deleteData=true` });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.ok(!calls.includes('d.erase'), 'library-overlapping torrent is not erased');
    assert.equal(await exists(join(libraryMovie, 'movie.mkv')), true, 'library file is kept');

    // MUSE leaves these files alone. Unmapped data is flagged d.custom5 for an erase hook; shared or
    // library-reaching data is erased without the flag, so a hook can't delete it either.
    const hook = ['d.custom5.set=1', 'd.erase'];
    const keep = ['d.custom5.set=', 'd.erase'];
    flags.set('DD44', '1'); // left by an earlier remove that failed at d.erase
    for (const [hash, kept, rpc, why] of [
      ['cc33', unmapped, hook, 'an unmapped path may be a different folder on MUSE\'s side'],
      ['dd44', shared, keep, 'another torrent still seeds this payload'],
      ['ff66', outside, keep, 'a symlink below the mapped mount points outside it'],
      ['gg77', libraryMovie, keep, 'a symlinked mapping folder points into the library'],
      ['hh88', stored, keep, 'a symlinked library folder points at this download'],
    ] as const) {
      calls.length = 0;
      const res = await app.inject({ method: 'DELETE', url: `/api/seeding/torrents/${client!.id}/${hash}?deleteData=true` });
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(calls.filter((c) => c !== 'd.multicall2'), rpc, why);
      assert.equal(await exists(kept), true, why);
    }
    assert.equal(flags.get('DD44'), '', 'a pre-set erase-hook flag is cleared before erasing shared data');
    await app.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await drop();
  }
});

// Root ignores the read-only folder this test uses to make the delete fail.
test('a failed rTorrent local delete is queued and retried until it succeeds', { skip: skip || (process.getuid?.() === 0 && 'running as root') }, async () => {
  const { db, drop } = await testDb('rtorrent_delete_retry');
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'muse-rt-retry-')));
  const parent = join(tmp, 'downloads');
  const download = join(parent, 'Movie.2024.1080p');
  try {
    await mkdir(download, { recursive: true });
    await writeFile(join(download, 'movie.mkv'), 'payload');
    const { rows: [client] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('rTorrent', 'rtorrent', '{"url":"http://rt.test:8000/RPC2"}', true, 'movies') returning id`,
    );
    await setSetting(db, 'pathMappings', [{ id: 'm1', clientId: client!.id, remote: '/remote', local: tmp }]);
    let listed = true;
    let eraseFails = false;
    let listFails = false;
    let jobsAtErase = -1;
    const fetchStub = (async (_url: string | URL, init?: RequestInit) => {
      const method = /<methodName>([^<]+)<\/methodName>/.exec(String(init?.body ?? ''))![1]!;
      if (method === 'd.erase' && eraseFails) return new Response('boom', { status: 500 });
      if (method === 'd.multicall2' && listFails) return new Response('boom', { status: 500 });
      if (method === 'd.erase') jobsAtErase = (await db.query(`select 1 from job where kind = 'delete-download-data'`)).rowCount ?? 0;
      const vals = ['AA11', 'Movie.2024.1080p', 7, 7, 0, 1, 1, 1, '/remote/downloads/Movie.2024.1080p', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Movie.2024.1080p', 1, 0, 0];
      const row = `<value><array><data>${vals.map((v) => (typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`)).join('')}</data></array></value>`;
      if (method === 'd.erase') listed = false;
      const body = method === 'd.multicall2' ? `<array><data>${listed ? row : ''}</data></array>` : '<i4>0</i4>';
      return new Response(`<methodResponse><params><param><value>${body}</value></param></params></methodResponse>`, { headers: { 'content-type': 'text/xml' } });
    }) as typeof fetch;
    const handlers = { 'delete-download-data': (p: Record<string, unknown>, m?: { attempts: number; maxAttempts: number }) => retryDownloadDataDelete(db, p, m, fetchStub) };
    const job = async () => (await db.query<{ status: string; attempts: number }>(`select status, attempts from job where kind = 'delete-download-data'`)).rows;
    const due = () => db.query(`update job set run_after = now() where kind = 'delete-download-data'`);
    const app = Fastify();
    seedingRoutes(app, { db, fetch: fetchStub });
    const del = () => app.inject({ method: 'DELETE', url: `/api/seeding/torrents/${client!.id}/aa11?deleteData=true` });

    // A cleanup job that runs while the removal is still in progress waits for it instead of finishing.
    await enqueue(db, 'delete-download-data', { clientId: client!.id, itemId: 'aa11', remote: '/remote/downloads/Movie.2024.1080p' });
    assert.equal(await runOne(db, handlers), true);
    assert.deepEqual(await job(), [{ status: 'queued', attempts: 1 }], 'torrent still listed: retried later, not done');
    assert.equal(await exists(download), true);
    await db.query(`delete from job where kind = 'delete-download-data'`);

    eraseFails = true;
    assert.notEqual((await del()).statusCode, 200);
    assert.deepEqual(await job(), [{ status: 'failed', attempts: 0 }], 'the client kept the torrent, so the cleanup is cancelled');
    assert.equal(await exists(download), true);

    // The removal fails while a cleanup job for the same data is running: the job must not be requeued afterwards.
    await db.query(`delete from job where kind = 'delete-download-data'`);
    await enqueue(db, 'delete-download-data', { clientId: client!.id, itemId: 'aa11', remote: '/remote/downloads/Movie.2024.1080p' }, { dedupeKey: `delete-download-data:${client!.id}:${download}` });
    assert.equal(await runOne(db, {
      'delete-download-data': async () => {
        assert.notEqual((await del()).statusCode, 200);
        throw new Error('still listed');
      },
    }), true);
    assert.deepEqual(await job(), [{ status: 'failed', attempts: 1 }], 'cancelled mid-run, not requeued');
    assert.equal(await exists(download), true);
    await db.query(`delete from job where kind = 'delete-download-data'`);
    eraseFails = false;

    await chmod(parent, 0o555); // MUSE can't delete inside the download folder yet
    const res = await del();
    await app.close();
    assert.equal(res.statusCode, 200, 'the client removal is committed even though the local delete failed');
    assert.equal(jobsAtErase, 1, 'the cleanup was persisted before d.erase');
    assert.equal(await exists(download), true);
    assert.deepEqual(await job(), [{ status: 'queued', attempts: 0 }]);

    listFails = true;
    await due();
    assert.equal(await runOne(db, handlers), true);
    assert.deepEqual(await job(), [{ status: 'queued', attempts: 1 }], 'client unreachable: retried, not marked done');
    listFails = false;

    await due();
    assert.equal(await runOne(db, handlers), true);
    assert.deepEqual(await job(), [{ status: 'queued', attempts: 2 }], 'still failing: backed off for another try');
    assert.equal(await exists(download), true);

    await chmod(parent, 0o755);
    await due();
    assert.equal(await runOne(db, handlers), true);
    assert.equal((await job())[0]!.status, 'done');
    assert.equal(await exists(download), false, 'the retry deleted the payload');
  } finally {
    await chmod(parent, 0o755).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true });
    await drop();
  }
});
