import { sendApprise, sendDiscord, sendNtfy, sendPushover, sendTelegram, sendWebhook } from './channels.ts';
import { NotifyError, type SendDeps } from './http.ts';
import { sendMail } from './smtp.ts';
import { defaultTemplates, render } from './template.ts';
import type { ChannelConfig, NotifyEvent, Rendered, Template } from './types.ts';
import { sendWebPush } from './webpush.ts';

export * from './types.ts';
export { defaultTemplates, displayName, preview, render, renderText, sampleEvent } from './template.ts';
export { route, type RouteRule } from './route.ts';
export { NotifyError, type FetchFn, type SendDeps } from './http.ts';
export { escapeHtml } from './channels.ts';
export { buildMessage, dotStuff, nodeSocketFactory, sendMail, type MailOptions, type SocketFactory } from './smtp.ts';
export { encryptPayload, generateVapidKeys, sendWebPush, vapidJwt, type WebPushOptions } from './webpush.ts';

/** Deliver an already-rendered message through one channel. */
export async function send(config: ChannelConfig, rendered: Rendered, event: NotifyEvent, deps: SendDeps = {}): Promise<void> {
  const f = deps.fetch ?? fetch;
  switch (config.type) {
    case 'discord': return sendDiscord(config, rendered, event, f);
    case 'telegram': return sendTelegram(config, rendered, event, f);
    case 'ntfy': return sendNtfy(config, rendered, event, f);
    case 'pushover': return sendPushover(config, rendered, event, f);
    case 'webhook': return sendWebhook(config, rendered, event, f);
    case 'apprise': return sendApprise(config, rendered, event, f);
    case 'email': {
      const { type: _t, ...smtp } = config;
      const text = event.url ? `${rendered.body}\n\n${event.url}` : rendered.body;
      return sendMail({ ...smtp, subject: rendered.title, text, now: deps.now }, deps.socketFactory);
    }
    case 'webpush': {
      const payload = JSON.stringify({ type: event.type, title: rendered.title, body: rendered.body, url: event.url, image: event.imageUrl });
      return sendWebPush({ ...config, payload, fetch: f, now: deps.now?.() });
    }
  }
}

/** Render with the given (or default) template for the event type, then send. */
export function notify(config: ChannelConfig, event: NotifyEvent, template?: Template, deps?: SendDeps): Promise<void> {
  return send(config, render(template ?? defaultTemplates[event.type], event), event, deps);
}

const SECRET_KEY = /token|password|key|auth|webhookurl|urls|headers|p256dh|endpoint/i;

/** String values under secret-looking keys (recursively), used to scrub error messages. */
function secretsOf(value: unknown, secret = false, out: string[] = []): string[] {
  if (typeof value === 'string' && secret && value.length >= 4) out.push(value);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) secretsOf(v, secret || SECRET_KEY.test(k), out);
  }
  return out;
}

/** Send a test notification. Never throws; the error message is plain language and never contains config values. */
export async function testChannel(config: ChannelConfig, deps?: SendDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await notify(config, { type: 'test', title: 'Test' }, undefined, deps);
    return { ok: true };
  } catch (err) {
    let msg = err instanceof NotifyError ? err.message : 'Something went wrong while sending the test notification.';
    for (const s of secretsOf(config).sort((a, b) => b.length - a.length)) msg = msg.split(s).join('•••');
    return { ok: false, error: msg };
  }
}
