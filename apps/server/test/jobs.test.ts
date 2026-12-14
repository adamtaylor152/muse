import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { HttpError } from '@muse/mediaserver';
import { diagnostic, enqueue, logHook, plainDetail, raise, resolve, runOne } from '../src/jobs.ts';
import { skip, testDb, url } from './db.ts';

let db: pg.Pool;
let drop: () => Promise<void>;
before(async () => { if (url) ({ db, drop } = await testDb('jobs')); });
after(async () => { if (url) await drop(); });

test('queue runs jobs once, dedupes, retries failures with backoff', { skip }, async () => {
  const seen: unknown[] = [];
  await enqueue(db, 'a', { n: 1 }, { dedupeKey: 'k' });
  await enqueue(db, 'a', { n: 2 }, { dedupeKey: 'k' });
  await enqueue(db, 'boom');
  const handlers = { a: async (p: unknown) => void seen.push(p), boom: async () => { throw new Error('nope'); } };
  while (await runOne(db, handlers));
  assert.deepEqual(seen, [{ n: 1 }], 'deduped');
  const { rows: [b] } = await db.query(`select status, attempts, error, run_after > now() as later from job where kind = 'boom'`);
  assert.deepEqual(b, { status: 'queued', attempts: 1, error: 'nope', later: true });
});

test('attention detail says which service failed, without the URL or response body', () => {
  assert.equal(
    plainDetail('HTTP 401 for https://discover.provider.plex.tv/library/sections/watchlist/all?includeGuids=1: {"Error":{"error":"Unauthorized","message":"Invalid token","statusCode":401}}. Signing in with Plex again usually fixes this.'),
    'discover.provider.plex.tv rejected the sign-in (HTTP 401). Signing in with Plex again usually fixes this.',
  );
  assert.equal(plainDetail('HTTP 502 for http://nas:32400/library: <html><body>Bad Gateway</body></html>'), 'nas had a problem of its own (HTTP 502)');
  assert.equal(plainDetail('HTTP 500 for http://nas:8096/Items: {"truncated":"bod'), 'nas had a problem of its own (HTTP 500)');
  assert.equal(plainDetail('HTTP 429 for https://api.trakt.tv/sync: Slow down'), 'api.trakt.tv is limiting requests (HTTP 429): Slow down');
  assert.equal(plainDetail('HTTP 404 for https://api.trakt.tv/x: . Try again.'), 'api.trakt.tv couldn’t find what was asked for (HTTP 404). Try again.');
  assert.equal(plainDetail('The download finished, but the only video file in it is 48 MB.'), 'The download finished, but the only video file in it is 48 MB.');
});

test('attention items dedupe and resolve', { skip }, async () => {
  await raise(db, { kind: 'x', title: 'One', dedupeKey: 'd' });
  await raise(db, { kind: 'x', title: 'One again', dedupeKey: 'd' });
  await resolve(db, 'd');
  const { rows } = await db.query(`select title, resolved_at is not null as done from attention`);
  assert.deepEqual(rows, [{ title: 'One again', done: true }]);
});

test('a logged error never carries credentials from a URL, a header or a JSON response body', async () => {
  const { sanitizeErrorMessage } = await import('../src/secrets.ts');
  const out = sanitizeErrorMessage('HTTP 500 for http://ms/x?X-Plex-Token=tok1&a=1: {"api_key":"key2","AccessToken": "tok3","user":{"Password":"pw\\"4"},"message":"scan failed"} Bearer tok5', 1000);
  for (const secret of ['tok1', 'key2', 'tok3', 'pw', 'tok5']) assert.ok(!out.includes(secret), `${secret} leaked: ${out}`);
  assert.match(out, /"message":"scan failed"/);
  // A body cut off mid-value (HttpError keeps only the start) is still redacted.
  assert.ok(!sanitizeErrorMessage('{"api_key":"abcdef').includes('abcdef'));
  assert.ok(!sanitizeErrorMessage('{"pin":123456,"ok":true}').includes('123456'));
});

test('the original error logged beside an alert keeps the status and address but no response body', () => {
  for (const body of ['{"pin":123456}', '{"anything":"s3cret"}', '<MediaContainer authToken="s3cret"/>', '[{"k":"s3cret"}]', '<html><body>s3cret 123456</body></html>']) {
    const out = diagnostic(new Error(`HTTP 500 for http://ms:8096/Library/Refresh?api_key=s3cret: ${body}`));
    assert.ok(!/s3cret|123456/.test(out), `${body} leaked: ${out}`);
    assert.match(out, /^HTTP 500 for http:\/\/ms:8096\/Library\/Refresh\?api_key=\[redacted\] \[response body omitted\]$/);
  }
  // Wording with no body, and an IPv6 address, come through whole.
  assert.equal(diagnostic(new Error("Can't reach [::1]:8096")), "Can't reach [::1]:8096");
  // The same failures as text, where only the wording says a body follows.
  for (const text of ['HTTP 500 for http://ms:8096/x: backup pin 123456', 'Home Assistant call failed (HTTP 500): s3cret', 'Indexer returned HTTP 500: [123456]', 'Bad answer [123456]']) {
    assert.ok(!/s3cret|123456/.test(diagnostic(text)), `${text} leaked: ${diagnostic(text)}`);
  }
});

test('raise logs the status and address of the original error and nothing of its body', async () => {
  const logged: string[] = [];
  const before = logHook.record;
  logHook.record = (_level, _source, message) => { logged.push(message); };
  const noDb = { query: async () => ({ rows: [] }) } as unknown as pg.Pool;
  try {
    for (const body of ['backup pin 123456 for admin', '[123456]', '{"pin":123456}', '<x authToken="123456"/>']) {
      await raise(noDb, { kind: 'media-server-down', tone: 'info', title: 'Couldn’t reach Den', detail: 'Den ran into an error of its own (HTTP 500).', cause: new HttpError(500, 'http://ms:8096/Library/Refresh?api_key=123456', body), dedupeKey: 'ms-down:test' });
    }
  } finally {
    logHook.record = before;
  }
  assert.equal(logged.length, 4);
  for (const line of logged) {
    assert.ok(!line.includes('123456'), `leaked: ${line}`);
    assert.match(line, /original error: HTTP 500 for http:\/\/ms:8096\/Library\/Refresh\?api_key=\S*redacted\S* \[response body omitted\]\)$/);
  }
});
