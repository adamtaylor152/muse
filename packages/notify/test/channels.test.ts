import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notify, send, testChannel, type ChannelConfig, type FetchFn, type NotifyEvent } from '../src/index.ts';

interface Call { url: string; init: RequestInit }
function stub(status = 200): { fetch: FetchFn; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response('{}', { status });
  }) as FetchFn;
  return { fetch: f, calls };
}
const headersOf = (c: Call) => c.init.headers as Record<string, string>;
const jsonOf = (c: Call) => JSON.parse(String(c.init.body));

const event: NotifyEvent = {
  type: 'imported', title: 'Tom & <Jerry>', year: 1940, kind: 'movie', quality: 'Bluray-1080p',
  imageUrl: 'https://img.example/p.jpg', url: 'http://muse.local/w/1',
};
const rendered = { title: 'Tom & <Jerry> is ready', body: 'Added to your library.' };

test('discord: embed with image, colour and link', async () => {
  const s = stub();
  await send({ type: 'discord', webhookUrl: 'https://discord.com/api/webhooks/1/abc', username: 'MUSE' }, rendered, event, s);
  const [c] = s.calls;
  assert.equal(c!.url, 'https://discord.com/api/webhooks/1/abc');
  assert.equal(c!.init.method, 'POST');
  const body = jsonOf(c!);
  assert.equal(body.username, 'MUSE');
  assert.deepEqual(body.embeds[0], { title: rendered.title, description: rendered.body, color: 0x2ecc71, url: event.url, image: { url: event.imageUrl } });
});

test('telegram: sendPhoto with escaped HTML caption, sendMessage without image', async () => {
  const s = stub();
  const cfg: ChannelConfig = { type: 'telegram', botToken: '123:SECRET', chatId: '-100' };
  await send(cfg, rendered, event, s);
  assert.equal(s.calls[0]!.url, 'https://api.telegram.org/bot123:SECRET/sendPhoto');
  const b = jsonOf(s.calls[0]!);
  assert.equal(b.parse_mode, 'HTML');
  assert.equal(b.photo, event.imageUrl);
  assert.equal(b.caption, '<b>Tom &amp; &lt;Jerry&gt; is ready</b>\nAdded to your library.\n<a href="http://muse.local/w/1">Open in MUSE</a>');
  await send(cfg, rendered, { ...event, imageUrl: undefined, url: undefined }, s);
  assert.match(s.calls[1]!.url, /\/sendMessage$/);
  assert.equal(jsonOf(s.calls[1]!).text, '<b>Tom &amp; &lt;Jerry&gt; is ready</b>\nAdded to your library.');
});

test('ntfy: topic POST with headers and token or basic auth', async () => {
  const s = stub();
  await send({ type: 'ntfy', serverUrl: 'https://ntfy.example/', topic: 'muse', token: 'tk_1', priority: 4 }, rendered, event, s);
  const c = s.calls[0]!;
  assert.equal(c.url, 'https://ntfy.example/muse');
  assert.equal(c.init.body, rendered.body);
  assert.deepEqual(headersOf(c), {
    Title: rendered.title, Tags: 'white_check_mark', Click: event.url, Attach: event.imageUrl, Priority: '4', Authorization: 'Bearer tk_1',
  });
  await send({ type: 'ntfy', topic: 'x', username: 'u', password: 'p' }, { title: 'Café', body: '' }, { type: 'test', title: 't' }, s);
  const h = headersOf(s.calls[1]!);
  assert.equal(s.calls[1]!.url, 'https://ntfy.sh/x');
  assert.equal(h.Authorization, `Basic ${Buffer.from('u:p').toString('base64')}`);
  assert.equal(h.Title, `=?UTF-8?B?${Buffer.from('Café').toString('base64')}?=`);
});

test('pushover: form POST', async () => {
  const s = stub();
  await send({ type: 'pushover', appToken: 'app', userKey: 'usr', priority: 1 }, rendered, event, s);
  const c = s.calls[0]!;
  assert.equal(c.url, 'https://api.pushover.net/1/messages.json');
  assert.equal(headersOf(c)['content-type'], 'application/x-www-form-urlencoded');
  const form = new URLSearchParams(String(c.init.body));
  assert.deepEqual(Object.fromEntries(form), { token: 'app', user: 'usr', title: rendered.title, message: rendered.body, url: event.url, priority: '1' });
});

test('webhook: JSON with custom method and headers', async () => {
  const s = stub();
  await send({ type: 'webhook', url: 'https://hook.example/x', method: 'PUT', headers: { 'X-Key': 'k' } }, rendered, event, s);
  const c = s.calls[0]!;
  assert.equal(c.init.method, 'PUT');
  assert.equal(headersOf(c)['X-Key'], 'k');
  assert.equal(headersOf(c)['content-type'], 'application/json');
  assert.deepEqual(jsonOf(c), { type: 'imported', title: rendered.title, body: rendered.body, event });
});

test('apprise: stateless urls or stored key', async () => {
  const s = stub();
  await send({ type: 'apprise', serverUrl: 'http://apprise:8000/', urls: 'tgram://a/b, mailto://c' }, rendered, event, s);
  assert.equal(s.calls[0]!.url, 'http://apprise:8000/notify');
  assert.deepEqual(jsonOf(s.calls[0]!), { title: rendered.title, body: rendered.body, type: 'success', urls: 'tgram://a/b, mailto://c' });
  await send({ type: 'apprise', serverUrl: 'http://apprise:8000', key: 'muse', tag: 'admins' }, rendered, { ...event, type: 'failed' }, s);
  assert.equal(s.calls[1]!.url, 'http://apprise:8000/notify/muse');
  assert.deepEqual(jsonOf(s.calls[1]!), { title: rendered.title, body: rendered.body, type: 'failure', tag: 'admins' });
});

test('notify renders the default template', async () => {
  const s = stub();
  await notify({ type: 'webhook', url: 'https://h' }, event, undefined, s);
  assert.equal(jsonOf(s.calls[0]!).title, 'Tom & <Jerry> (1940) is ready');
});

test('testChannel: ok, plain errors, never leaks secrets', async () => {
  const s = stub();
  assert.deepEqual(await testChannel({ type: 'discord', webhookUrl: 'https://d/x' }, s), { ok: true });
  assert.equal(jsonOf(s.calls[0]!).embeds[0].title, 'Test notification from MUSE');

  const bad = await testChannel({ type: 'telegram', botToken: '123:SECRET', chatId: '1' }, stub(401));
  assert.equal(bad.ok, false);
  assert.equal(!bad.ok && bad.error, 'Telegram rejected the notification (HTTP 401). Check the token or credentials.');

  const throwing = (async () => { throw new TypeError('fetch failed for https://api.telegram.org/bot123:SECRET'); }) as FetchFn;
  const down = await testChannel({ type: 'telegram', botToken: '123:SECRET', chatId: '1' }, { fetch: throwing });
  assert.ok(!down.ok && !down.error.includes('SECRET') && /Couldn't reach Telegram/.test(down.error));
});
