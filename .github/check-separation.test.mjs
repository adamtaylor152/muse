import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hash, named, violations } from './check-separation.mjs';

test('a new way to play the library is caught', () => {
  for (const [file, text] of [
    ['apps/server/src/library.ts', 'return reply.send(createReadStream(path));'],
    ['apps/server/src/routes-core.ts', "import { streamAudioWithProfile } from './music-audio.ts';"],
    ['apps/server/src/streams.ts', 'return reply.send(child.stdout);'],
    ['apps/server/src/music-audio.ts', "['-f', 'hls', out]"],
    ['apps/server/src/app.ts', "app.get('/api/video/files/:id/stream', h)"],
    ['apps/web/src/work.tsx', '<video src={src} controls />'],
    ['apps/web/src/work.tsx', "document.createElement('video')"],
    ['apps/web/package.json', '"hls.js": "^1.6.0"'],
  ]) assert.ok(violations(file, text).length, `${file}: ${text}`);
});

test('what is there today, and ordinary code, is not', () => {
  for (const [file, text] of [
    ['apps/server/src/web.ts', 'return reply.send(createReadStream(file));'],
    ['apps/server/src/music-power.ts', 'return streamAudioWithProfile(req, reply, row, {});'],
    ['apps/server/src/plays.ts', 'const videoCodec = stream.codec;'],
    ['apps/server/test/x.test.ts', "app.inject('/api/video/files/1')"],
    ['docs/API.md', 'createReadStream(path)'],
  ]) assert.deepEqual(violations(file, text), [], `${file}: ${text}`);
});

test('a product on the list is found however it is written, and the failure does not say which', () => {
  const names = new Set([hash('otherapp')]);
  for (const s of ['Otherapp', 'an OTHERAPP_KEY', 'openOtherapp()', '@otherapp/web', 'otherapp.example']) assert.ok(named(s, names), s);
  for (const s of ['other app', 'another apparatus', '']) assert.ok(!named(s, names), s);
});
