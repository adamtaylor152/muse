import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { encodeWord, NotifyError } from './http.ts';

export interface SocketFactory {
  connect(opts: { host: string; port: number; secure: boolean; rejectUnauthorized?: boolean; timeoutMs?: number }): Promise<Duplex>;
  startTls(socket: Duplex, opts: { host: string; rejectUnauthorized?: boolean; timeoutMs?: number }): Promise<Duplex>;
}

const withConnectTimeout = <T extends net.Socket>(socket: T, timeoutMs: number, connectEvent: 'connect' | 'secureConnect'): Promise<T> =>
  new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('error', onErr);
      socket.off(connectEvent, onOk);
      fn();
    };
    const onOk = () => done(() => resolve(socket));
    const onErr = (err: Error) => done(() => { socket.destroy(); reject(err); });
    const timer = setTimeout(() => {
      done(() => {
        socket.destroy();
        reject(new NotifyError('The mail server timed out while connecting.', 'timeout'));
      });
    }, timeoutMs);
    socket.once('error', onErr);
    socket.once(connectEvent, onOk);
  });

export const nodeSocketFactory: SocketFactory = {
  connect: ({ host, port, secure, rejectUnauthorized, timeoutMs = 30_000 }) => {
    const s = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: rejectUnauthorized ?? true })
      : net.connect({ host, port });
    return withConnectTimeout(s, timeoutMs, secure ? 'secureConnect' : 'connect');
  },
  startTls: (socket, { host, rejectUnauthorized, timeoutMs = 30_000 }) => {
    const s = tls.connect({ socket: socket as net.Socket, servername: host, rejectUnauthorized: rejectUnauthorized ?? true });
    return withConnectTimeout(s, timeoutMs, 'secureConnect');
  },
};

export interface MailOptions {
  host: string;
  port?: number;
  secure?: boolean;
  starttls?: 'auto' | 'required' | 'never';
  username?: string;
  password?: string;
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  clientName?: string;
  rejectUnauthorized?: boolean;
  timeoutMs?: number;
  now?: () => Date;
}

interface Reply { code: number; lines: string[] }

/** Reads CRLF-terminated, possibly multi-line SMTP replies from a socket. */
class ReplyReader {
  private buf = '';
  private lines: string[] = [];
  private ready: Reply[] = [];
  private waiter: ((r: Reply | Error) => void) | undefined;
  private failure: Error | undefined;
  private socket: Duplex;
  constructor(socket: Duplex) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onEnd);
    socket.on('close', this.onEnd);
  }
  private onData = (chunk: Buffer | string) => {
    this.buf += chunk.toString();
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '');
      this.buf = this.buf.slice(i + 1);
      this.lines.push(line);
      if (line[3] !== '-') {
        this.ready.push({ code: Number(line.slice(0, 3)), lines: this.lines.map((l) => l.slice(4)) });
        this.lines = [];
      }
    }
    this.flush();
  };
  private onEnd = () => {
    this.failure ??= new NotifyError('The mail server closed the connection unexpectedly.', 'closed');
    this.flush();
  };
  private flush() {
    if (!this.waiter) return;
    const next = this.ready.shift() ?? this.failure;
    if (!next) return;
    const w = this.waiter;
    this.waiter = undefined;
    w(next);
  }
  next(timeoutMs: number): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiter = undefined; reject(new NotifyError('The mail server stopped responding.', 'timeout')); }, timeoutMs);
      this.waiter = (r) => { clearTimeout(t); r instanceof Error ? reject(r) : resolve(r); };
      this.flush();
    });
  }
  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onEnd);
    this.socket.off('close', this.onEnd);
  }
}

const CTRL_CHARS = /[\r\n\0]/;

function assertSafeHeader(value: string, label: string): string {
  if (CTRL_CHARS.test(value)) {
    throw new NotifyError(`Invalid control characters in SMTP ${label}.`, 'invalid_input');
  }
  return value;
}

const addr = (s: string) => {
  assertSafeHeader(s, 'address');
  const extracted = (/<([^>]+)>/.exec(s)?.[1] ?? s).trim();
  if (!extracted || CTRL_CHARS.test(extracted) || /[<>]/.test(extracted)) {
    throw new NotifyError('Invalid SMTP email address.', 'invalid_input');
  }
  return extracted;
};

/** Dot-stuff and normalise to CRLF line endings (RFC 5321 §4.5.2). */
export function dotStuff(data: string): string {
  return data.replace(/\r?\n/g, '\r\n').split('\r\n').map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n');
}

function rfc5322Date(d: Date): string {
  return d.toUTCString().replace(/GMT$/, '+0000');
}

export function buildMessage(o: MailOptions, eightBit: boolean): string {
  const safeFrom = assertSafeHeader(o.from, 'sender');
  const safeTo = o.to.map((t) => assertSafeHeader(t, 'recipient'));
  const domain = addr(safeFrom).split('@')[1] ?? 'muse.local';
  const b64 = (s: string) => (Buffer.from(s, 'utf8').toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
  const common = [
    `From: ${safeFrom}`,
    `To: ${safeTo.join(', ')}`,
    `Subject: ${encodeWord(assertSafeHeader(o.subject, 'subject'))}`,
    `Date: ${rfc5322Date(o.now?.() ?? new Date())}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
  ];
  if (o.html) {
    const boundary = `muse_${randomBytes(10).toString('hex')}`;
    const headers = [...common, `Content-Type: multipart/alternative; boundary="${boundary}"`];
    const parts = [
      `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(o.text)}`,
      `--${boundary}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(o.html)}`,
      `--${boundary}--`,
    ];
    return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}`;
  }
  const headers = [
    ...common,
    'Content-Type: text/plain; charset=utf-8',
    `Content-Transfer-Encoding: ${eightBit ? '8bit' : 'base64'}`,
  ];
  const body = eightBit ? o.text : b64(o.text);
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

/** Send one plain-text email. Throws NotifyError with a user-safe message on failure. */
export async function sendMail(o: MailOptions, factory: SocketFactory = nodeSocketFactory): Promise<void> {
  const clientName = assertSafeHeader(o.clientName ?? 'muse.local', 'client name');
  const mailFrom = addr(o.from);
  const rcptTo = o.to.map(addr);
  assertSafeHeader(o.subject, 'subject');
  const port = o.port ?? (o.secure ? 465 : 587);
  const secure = o.secure ?? port === 465;
  const timeout = o.timeoutMs ?? 30_000;
  let socket: Duplex;
  try {
    socket = await factory.connect({ host: o.host, port, secure, rejectUnauthorized: o.rejectUnauthorized, timeoutMs: timeout });
  } catch (err) {
    if (err instanceof NotifyError) throw err;
    throw new NotifyError(`Couldn't connect to the mail server at ${o.host}:${port}.`, 'unreachable');
  }
  let reader = new ReplyReader(socket);
  const send = async (line: string, expect: number[], what: string): Promise<Reply> => {
    if (line) socket.write(`${line}\r\n`);
    const r = await reader.next(timeout);
    if (!expect.includes(r.code)) throw new NotifyError(`The mail server ${what} (${r.code}).`, `smtp_${r.code}`);
    return r;
  };
  try {
    await send('', [220], "didn't greet us");
    const ehlo = `EHLO ${clientName}`;
    let caps = (await send(ehlo, [250], 'rejected EHLO')).lines.slice(1).map((l) => l.toUpperCase());
    const mode = o.starttls ?? 'auto';
    if (!secure && mode !== 'never') {
      const offered = caps.some((c) => c === 'STARTTLS');
      if (!offered && mode === 'required') throw new NotifyError("The mail server doesn't support STARTTLS, which is required.", 'no_starttls');
      if (offered) {
        await send('STARTTLS', [220], 'refused STARTTLS');
        reader.detach();
        try {
          socket = await factory.startTls(socket, { host: o.host, rejectUnauthorized: o.rejectUnauthorized, timeoutMs: timeout });
        } catch {
          throw new NotifyError("Couldn't establish a secure connection to the mail server.", 'tls');
        }
        reader = new ReplyReader(socket);
        caps = (await send(ehlo, [250], 'rejected EHLO')).lines.slice(1).map((l) => l.toUpperCase());
      }
    }
    if (o.username) {
      const auth = caps.find((c) => c.startsWith('AUTH'))?.split(/[\s=]+/).slice(1) ?? [];
      const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
      const fail = 'rejected the username or password';
      if (auth.includes('PLAIN') || !auth.includes('LOGIN')) {
        await send(`AUTH PLAIN ${b64(`\0${o.username}\0${o.password ?? ''}`)}`, [235], fail);
      } else {
        await send('AUTH LOGIN', [334], fail);
        await send(b64(o.username), [334], fail);
        await send(b64(o.password ?? ''), [235], fail);
      }
    }
    const eightBit = caps.includes('8BITMIME');
    await send(`MAIL FROM:<${mailFrom}>${eightBit ? ' BODY=8BITMIME' : ''}`, [250], 'rejected the sender address');
    for (const to of rcptTo) await send(`RCPT TO:<${to}>`, [250, 251], `rejected the recipient ${to}`);
    await send('DATA', [354], 'refused the message');
    await send(`${dotStuff(buildMessage(o, eightBit))}\r\n.`, [250], 'refused the message');
    socket.write('QUIT\r\n');
    await reader.next(timeout).catch(() => undefined);
  } finally {
    reader.detach();
    socket.destroy();
  }
}
