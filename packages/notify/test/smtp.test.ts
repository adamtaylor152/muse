import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import { dotStuff, sendMail, testChannel, type SocketFactory } from '../src/index.ts';

interface FakeOpts { caps: string[]; user?: string; pass?: string; rejectRcpt?: boolean }
interface Log { lines: string[]; data: string[]; tls: boolean; connect?: { host: string; port: number; secure: boolean } }

/** In-memory SMTP server speaking over a Duplex; STARTTLS "upgrades" to a fresh Duplex sharing state. */
function fakeServer(o: FakeOpts) {
  const log: Log = { lines: [], data: [], tls: false };
  const makeSocket = (greet: boolean): Duplex => {
    let buf = '';
    let inData = false;
    const sock: Duplex = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        buf += chunk.toString();
        const reply = (s: string) => setImmediate(() => sock.push(`${s}\r\n`));
        while (true) {
          if (inData) {
            const end = buf.indexOf('\r\n.\r\n');
            if (end < 0) break;
            log.data.push(buf.slice(0, end));
            buf = buf.slice(end + 5);
            inData = false;
            reply('250 2.0.0 queued');
            continue;
          }
          const i = buf.indexOf('\r\n');
          if (i < 0) break;
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          log.lines.push(line);
          const [verb] = line.split(' ');
          const authStep = log.lines.at(-2)?.startsWith('AUTH LOGIN') ? 1 : log.lines.at(-3)?.startsWith('AUTH LOGIN') ? 2 : 0;
          if (authStep === 1) { log.lines[log.lines.length - 1] = `login-user:${Buffer.from(line, 'base64')}`; reply('334 UGFzc3dvcmQ6'); }
          else if (authStep === 2) { const ok = Buffer.from(line, 'base64').toString() === o.pass; log.lines[log.lines.length - 1] = 'login-pass'; reply(ok ? '235 ok' : '535 bad'); }
          else if (verb === 'EHLO') {
            const caps = log.tls ? o.caps.filter((c) => c !== 'STARTTLS') : o.caps;
            reply(['fake.example', ...caps].map((c, n, a) => `250${n === a.length - 1 ? ' ' : '-'}${c}`).join('\r\n'));
          } else if (verb === 'STARTTLS') reply('220 go ahead');
          else if (verb === 'AUTH' && line.startsWith('AUTH PLAIN ')) {
            const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
            reply(u === o.user && p === o.pass ? '235 ok' : '535 bad credentials');
          } else if (line === 'AUTH LOGIN') reply('334 VXNlcm5hbWU6');
          else if (verb === 'MAIL') reply('250 ok');
          else if (verb === 'RCPT') reply(o.rejectRcpt ? '550 no such user' : '250 ok');
          else if (verb === 'DATA') { inData = true; reply('354 go'); }
          else if (verb === 'QUIT') { reply('221 bye'); setImmediate(() => sock.push(null)); }
          else reply('502 unknown');
        }
        cb();
      },
    });
    if (greet) setImmediate(() => sock.push('220 fake.example ESMTP\r\n'));
    return sock;
  };
  const factory: SocketFactory = {
    connect: async (c) => { log.connect = { host: c.host, port: c.port, secure: c.secure }; return makeSocket(true); },
    startTls: async () => { log.tls = true; return makeSocket(false); },
  };
  return { log, factory };
}

const base = { host: 'smtp.example', from: 'MUSE <muse@example.com>', to: ['a@example.com', 'b@example.com'], subject: 'Hello', text: 'Hi' };

test('dotStuff escapes leading dots and normalises CRLF', () => {
  assert.equal(dotStuff('a\n.b\r\n..c\n.'), 'a\r\n..b\r\n...c\r\n..');
});

test('full dialogue: STARTTLS, AUTH PLAIN, 8BITMIME, dot-stuffing, headers', async () => {
  const { log, factory } = fakeServer({ caps: ['PIPELINING', 'STARTTLS', 'AUTH LOGIN PLAIN', '8BITMIME'], user: 'bob', pass: 'pw' });
  const now = () => new Date('2026-12-07T10:00:00Z');
  await sendMail({ ...base, username: 'bob', password: 'pw', subject: 'Ready: Amélie', text: 'Line\n.leading dot\nÜnïcode', now }, factory);
  assert.deepEqual(log.connect, { host: 'smtp.example', port: 587, secure: false });
  assert.equal(log.tls, true);
  const verbs = log.lines.map((l) => l.split(' ')[0]);
  assert.deepEqual(verbs, ['EHLO', 'STARTTLS', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'RCPT', 'DATA', 'QUIT']);
  assert.equal(log.lines[4], 'MAIL FROM:<muse@example.com> BODY=8BITMIME');
  assert.equal(log.lines[5], 'RCPT TO:<a@example.com>');
  const [msg] = log.data;
  const [head, body] = msg!.split('\r\n\r\n');
  assert.match(head!, /^From: MUSE <muse@example.com>$/m);
  assert.match(head!, /^To: a@example.com, b@example.com$/m);
  assert.match(head!, new RegExp(`^Subject: =\\?UTF-8\\?B\\?${Buffer.from('Ready: Amélie').toString('base64').replace(/[+/=]/g, '\\$&')}\\?=$`, 'm'));
  assert.match(head!, /^Date: Mon, 07 Dec 2026 10:00:00 \+0000$/m);
  assert.match(head!, /^Message-ID: <[0-9a-f]{24}@example\.com>$/m);
  assert.match(head!, /^MIME-Version: 1\.0$/m);
  assert.match(head!, /^Content-Type: text\/plain; charset=utf-8$/m);
  assert.match(head!, /^Content-Transfer-Encoding: 8bit$/m);
  assert.equal(body, 'Line\r\n..leading dot\r\nÜnïcode');
});

test('AUTH LOGIN when PLAIN is not offered; base64 body without 8BITMIME; implicit TLS on 465', async () => {
  const { log, factory } = fakeServer({ caps: ['AUTH LOGIN'], user: 'bob', pass: 'pw' });
  await sendMail({ ...base, port: 465, username: 'bob', password: 'pw', text: 'é' }, factory);
  assert.equal(log.connect?.secure, true);
  assert.deepEqual(log.lines.slice(1, 4), ['AUTH LOGIN', 'login-user:bob', 'login-pass']);
  assert.match(log.data[0]!, /Content-Transfer-Encoding: base64\r\n\r\nw6k=$/);
});

test('STARTTLS required but not offered fails before sending credentials', async () => {
  const { log, factory } = fakeServer({ caps: ['AUTH PLAIN'] });
  await assert.rejects(sendMail({ ...base, starttls: 'required', username: 'u', password: 'p' }, factory), /doesn't support STARTTLS/);
  assert.deepEqual(log.lines, ['EHLO muse.local']);
});

test('bad credentials and rejected recipients produce plain errors without secrets', async () => {
  const { factory } = fakeServer({ caps: ['AUTH PLAIN'], user: 'bob', pass: 'right' });
  const r = await testChannel({ type: 'email', ...base, username: 'bob', password: 'wrong-pw', starttls: 'never' }, { socketFactory: factory });
  assert.deepEqual(r, { ok: false, error: 'The mail server rejected the username or password (535).' });
  const f2 = fakeServer({ caps: [], rejectRcpt: true }).factory;
  await assert.rejects(sendMail(base, f2), /rejected the recipient a@example.com \(550\)/);
});

test('email channel sends the test notification', async () => {
  const { log, factory } = fakeServer({ caps: ['8BITMIME'] });
  assert.deepEqual(await testChannel({ type: 'email', ...base }, { socketFactory: factory }), { ok: true });
  assert.match(log.data[0]!, /Subject: Test notification from MUSE/);
  assert.match(log.data[0]!, /notifications are working\.$/);
});
