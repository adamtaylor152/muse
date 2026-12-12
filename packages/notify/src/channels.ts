import { encodeWord, request, type FetchFn } from './http.ts';
import type { ChannelConfig, EventType, NotifyEvent, Rendered } from './types.ts';

type Cfg<T extends ChannelConfig['type']> = Extract<ChannelConfig, { type: T }>;

const trimSlash = (s: string) => s.replace(/\/+$/, '');
const json = (body: unknown, extra: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...extra },
  body: JSON.stringify(body),
});

type Tone = 'success' | 'info' | 'warning' | 'failure';
const TONE: Record<EventType, Tone> = {
  grabbed: 'info', imported: 'success', upgraded: 'success', failed: 'failure',
  'request.created': 'info', 'request.approved': 'success', 'request.declined': 'warning', 'request.available': 'success',
  'issue.created': 'warning', 'issue.resolved': 'success', health: 'warning',
  'playback.started': 'info', 'playback.transcode': 'warning', 'playback.concurrent': 'warning', 'media.digest': 'info',
  test: 'info',
};
const COLOR: Record<Tone, number> = { success: 0x2ecc71, info: 0x3498db, warning: 0xf1c40f, failure: 0xe74c3c };
const NTFY_TAG: Record<EventType, string> = {
  grabbed: 'arrow_down', imported: 'white_check_mark', upgraded: 'arrow_up', failed: 'x',
  'request.created': 'inbox_tray', 'request.approved': 'thumbsup', 'request.declined': 'thumbsdown', 'request.available': 'tada',
  'issue.created': 'warning', 'issue.resolved': 'wrench', health: 'rotating_light',
  'playback.started': 'arrow_forward', 'playback.transcode': 'zap', 'playback.concurrent': 'busts_in_silhouette', 'media.digest': 'newspaper',
  test: 'bell',
};

export async function sendDiscord(c: Cfg<'discord'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const embed: Record<string, unknown> = { title: r.title.slice(0, 256), description: r.body.slice(0, 4096), color: COLOR[TONE[e.type]] };
  if (e.url) embed.url = e.url;
  if (e.imageUrl) embed.image = { url: e.imageUrl };
  const body: Record<string, unknown> = { embeds: [embed] };
  if (c.username) body.username = c.username;
  if (c.avatarUrl) body.avatar_url = c.avatarUrl;
  await request(f, 'Discord', c.webhookUrl, json(body));
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Builds Telegram HTML content guaranteed not to exceed `maxLen` without bisecting HTML tags, entities, or UTF-16 surrogate pairs. */
function formatTelegramHtml(title: string, body: string | undefined, url: string | undefined, maxLen: number): string {
  const link = url ? `\n<a href="${escapeHtml(url)}">Open in MUSE</a>` : '';
  const sliceSafe = (raw: string, len: number): string => {
    if (len <= 0) return '';
    let end = len;
    const last = raw.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
    return raw.slice(0, end);
  };
  const fitPlain = (raw: string, budget: number): string => {
    if (budget <= 0) return '';
    if (escapeHtml(raw).length <= budget) return escapeHtml(raw);
    let lo = 0;
    let hi = raw.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (escapeHtml(`${sliceSafe(raw, mid)}…`).length <= budget) lo = mid;
      else hi = mid - 1;
    }
    const safe = sliceSafe(raw, lo);
    return safe ? escapeHtml(`${safe}…`) : '';
  };

  const full = `<b>${escapeHtml(title)}</b>${body ? `\n${escapeHtml(body)}` : ''}${link}`;
  if (full.length <= maxLen) return full;

  const suffix = link.length + '<b></b>'.length <= maxLen ? link : '';
  const titleBudget = Math.max(0, maxLen - '<b></b>'.length - suffix.length);
  const safeTitle = `<b>${fitPlain(title, titleBudget)}</b>`;
  if (!body) return `${safeTitle}${suffix}`;

  const bodyBudget = maxLen - safeTitle.length - suffix.length - 1;
  const safeBody = bodyBudget > 1 ? fitPlain(body, bodyBudget) : '';
  return `${safeTitle}${safeBody ? `\n${safeBody}` : ''}${suffix}`;
}

export async function sendTelegram(c: Cfg<'telegram'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const base = `${trimSlash(c.apiUrl ?? 'https://api.telegram.org')}/bot${c.botToken}`;
  const common = { chat_id: c.chatId, parse_mode: 'HTML', disable_notification: c.silent ?? false };
  if (e.imageUrl) {
    const caption = formatTelegramHtml(r.title, r.body, e.url, 1024);
    await request(f, 'Telegram', `${base}/sendPhoto`, json({ ...common, photo: e.imageUrl, caption }));
  } else {
    const text = formatTelegramHtml(r.title, r.body, e.url, 4096);
    await request(f, 'Telegram', `${base}/sendMessage`, json({ ...common, text, link_preview_options: { is_disabled: true } }));
  }
}

export async function sendNtfy(c: Cfg<'ntfy'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const headers: Record<string, string> = { Title: encodeWord(r.title), Tags: NTFY_TAG[e.type] };
  if (e.url) headers.Click = e.url;
  if (e.imageUrl) headers.Attach = e.imageUrl;
  if (c.priority) headers.Priority = String(c.priority);
  if (c.token) headers.Authorization = `Bearer ${c.token}`;
  else if (c.username) headers.Authorization = `Basic ${Buffer.from(`${c.username}:${c.password ?? ''}`).toString('base64')}`;
  const url = `${trimSlash(c.serverUrl ?? 'https://ntfy.sh')}/${encodeURIComponent(c.topic)}`;
  await request(f, 'ntfy', url, { method: 'POST', headers, body: r.body || r.title });
}

export async function sendPushover(c: Cfg<'pushover'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const form = new URLSearchParams({ token: c.appToken, user: c.userKey, title: r.title, message: r.body || r.title });
  if (e.url) form.set('url', e.url);
  if (c.priority !== undefined) form.set('priority', String(c.priority));
  if (c.priority === 2) { form.set('retry', '60'); form.set('expire', '3600'); }
  if (c.device) form.set('device', c.device);
  await request(f, 'Pushover', 'https://api.pushover.net/1/messages.json', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
  });
}

export async function sendWebhook(c: Cfg<'webhook'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const init = json({ type: e.type, title: r.title, body: r.body, event: e }, c.headers);
  init.method = c.method ?? 'POST';
  await request(f, 'The webhook', c.url, init);
}

export async function sendApprise(c: Cfg<'apprise'>, r: Rendered, e: NotifyEvent, f: FetchFn): Promise<void> {
  const base = trimSlash(c.serverUrl);
  const url = c.key ? `${base}/notify/${encodeURIComponent(c.key)}` : `${base}/notify`;
  const body: Record<string, unknown> = { title: r.title, body: r.body || r.title, type: TONE[e.type] };
  if (!c.key) body.urls = c.urls ?? '';
  if (c.tag) body.tag = c.tag;
  await request(f, 'Apprise', url, json(body));
}
