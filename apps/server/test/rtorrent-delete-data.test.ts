import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { setSetting } from '../src/jobs.ts';
import { seedingRoutes } from '../src/seeding.ts';
import { skip, testDb } from './db.ts';

const exists = (p: string) => stat(p).then(() => true, () => false);

test('rTorrent remove with deleteData deletes the mapped content path locally and never a library path', { skip }, async () => {
  const { db, drop } = await testDb('rtorrent_delete');
  const tmp = await mkdtemp(join(tmpdir(), 'muse-rt-delete-'));
  try {
    const download = join(tmp, 'downloads', 'Movie.2024.1080p');
    const library = join(tmp, 'library');
    const libraryMovie = join(library, 'Movie.2024');
    await mkdir(download, { recursive: true });
    await mkdir(libraryMovie, { recursive: true });
    await writeFile(join(download, 'movie.mkv'), 'payload');
    await writeFile(join(libraryMovie, 'movie.mkv'), 'library');
    await db.query(`insert into root_folder (path, kind) values ($1, 'movie')`, [library]);
    const { rows: [client] } = await db.query<{ id: string }>(
      `insert into download_client (name, implementation, settings, enabled, category)
       values ('rTorrent', 'rtorrent', '{"url":"http://rt.test:8000/RPC2"}', true, 'movies') returning id`,
    );
    // rTorrent sees /remote; MUSE sees the same files under tmp.
    await setSetting(db, 'pathMappings', [{ id: 'm1', clientId: client!.id, remote: '/remote', local: tmp }]);

    const calls: string[] = [];
    const row = (vals: (string | number)[]) =>
      `<value><array><data>${vals.map((v) => (typeof v === 'number' ? `<value><i8>${v}</i8></value>` : `<value><string>${v}</string></value>`)).join('')}</data></array></value>`;
    const xml = (body: string) => new Response(`<methodResponse><params><param><value>${body}</value></param></params></methodResponse>`, { headers: { 'content-type': 'text/xml' } });
    const fetchStub = (async (_url: string | URL, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const method = /<methodName>([^<]+)<\/methodName>/.exec(body)![1]!;
      calls.push(method);
      if (method === 'd.multicall2') {
        // hash, name, size, done, rate, open, active, complete, dir, label, ratio, message, peers, hashing, finished, base_path, multi, up, is_meta
        return xml(`<array><data>
          ${row(['AA11', 'Movie.2024.1080p', 7, 7, 0, 1, 1, 1, '/remote/downloads/Movie.2024.1080p', 'movies', 2000, '', 0, 0, 0, '/remote/downloads/Movie.2024.1080p', 1, 0, 0])}
          ${row(['BB22', 'Movie.2024', 7, 7, 0, 1, 1, 1, '/remote/library/Movie.2024', 'movies', 2000, '', 0, 0, 0, '/remote/library/Movie.2024', 1, 0, 0])}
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

    calls.length = 0;
    const refused = await app.inject({ method: 'DELETE', url: `/api/seeding/torrents/${client!.id}/bb22?deleteData=true` });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.ok(!calls.includes('d.erase'), 'library-overlapping torrent is not erased');
    assert.equal(await exists(join(libraryMovie, 'movie.mkv')), true, 'library file is kept');
    await app.close();
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await drop();
  }
});
