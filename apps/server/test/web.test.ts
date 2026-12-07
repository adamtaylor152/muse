import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import { serveWeb } from '../src/web.ts';

let dir: string;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'muse-web-'));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>MUSE</title>');
  await writeFile(join(dir, 'assets', 'app-abc.js'), 'console.log(1)');
  await writeFile(join(dir, '..', 'muse-web-secret.txt'), 'nope');
});
after(async () => { await rm(dir, { recursive: true, force: true }); await rm(join(dir, '..', 'muse-web-secret.txt'), { force: true }); });

test('serves the web build, falls back to index.html, never leaves its folder', async () => {
  const app = Fastify();
  serveWeb(app, dir);
  const index = await app.inject({ url: '/' });
  assert.match(index.headers['content-type'] as string, /text\/html/);
  assert.equal(index.headers['cache-control'], 'no-cache');
  const js = await app.inject({ url: '/assets/app-abc.js' });
  assert.equal(js.body, 'console.log(1)');
  assert.match(js.headers['cache-control'] as string, /immutable/);
  assert.match((await app.inject({ url: '/settings' })).body, /<title>MUSE/, 'unknown paths get the app');
  assert.doesNotMatch((await app.inject({ url: '/%2e%2e/muse-web-secret.txt' })).body, /nope/);
  assert.doesNotMatch((await app.inject({ url: '/..%2fmuse-web-secret.txt' })).body, /nope/);
  assert.equal((await app.inject({ url: '/api/nothing' })).statusCode, 404);
  await app.close();
});
