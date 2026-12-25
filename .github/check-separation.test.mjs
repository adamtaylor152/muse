import assert from 'node:assert/strict';
import { test } from 'node:test';
import { violations } from './check-separation.mjs';

test('a new way to play the library is caught', () => {
  for (const [file, text] of [
    ['apps/server/src/library.ts', 'return reply.send(createReadStream(path));'],
    ['apps/server/src/routes-core.ts', "import { streamAudioWithProfile } from './music-audio.ts';"],
    ['apps/server/src/web.ts', 'reply.send(createReadStream(page)); reply.send(createReadStream(film));'], // one is allowed
    ['apps/server/src/streams.ts', 'return reply.send(child.stdout);'],
    ['apps/server/src/music-audio.ts', "['-f', 'hls', out]"],
    ['apps/server/src/app.ts', "app.get('/api/video/files/:id/stream', h)"],
    ['apps/web/src/work.tsx', '<video src={src} controls />'],
    ['apps/web/src/work.tsx', "document.createElement('video')"],
    ['apps/web/package.json', '"hls.js": "^1.6.0"'],
    ['apps/web/src/work.tsx', "import Plyr from 'plyr';"],
    ['apps/server/src/library.ts', "app.get('/watch/:id', h)"],
    ['apps/server/src/library.ts', "reply.header('X-Accel-Redirect', path)"],
    ['apps/server/src/library.ts', 'await pipeline(child.stdout, reply.raw);'],
    ['apps/server/src/library.ts', "['-movflags', 'frag_keyframe+empty_moov', 'pipe:1']"],
  ]) assert.ok(violations(file, text).length, `${file}: ${text}`);
});

test('what is there today, and ordinary code, is not', () => {
  for (const [file, text] of [
    ['apps/server/src/web.ts', 'return reply.send(createReadStream(file));'],
    ['apps/server/src/music-power.ts', 'return streamAudioWithProfile(req, reply, row, {});'],
    ['apps/server/src/plays.ts', 'const videoCodec = stream.codec;'],
    ['apps/server/test/x.test.ts', "app.inject('/api/video/files/1')"],
    ['apps/web/src/work.tsx', '// a <video> would go here\nconst a = 1; /* or a\n <video> here */'],
    ['apps/server/src/library.ts', "app.get<{ Params: { id: string } }>('/api/works/:id', h)"],
    ['docs/API.md', 'createReadStream(path)'],
  ]) assert.deepEqual(violations(file, text), [], `${file}: ${text}`);
});

test('an address, a pattern or a comment does not hide what follows it', () => {
  assert.ok(violations('apps/server/src/library.ts', "app.get('/api/*', h); reply.send(createReadStream(p)); /* end */").length);
  assert.ok(violations('apps/server/src/library.ts', '// all under /* is sent\nreply.send(createReadStream(p));\n/** Next. */').length);
  assert.ok(violations('apps/web/src/work.tsx', "const u = 'https://example.test'; const v = <video src={u} />;").length);
});
