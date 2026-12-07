import type { EventType, NotifyEvent, Rendered, Template } from './types.ts';

const PLACEHOLDER = /\{\{\s*([a-zA-Z]+)\s*\}\}/g;

/** "Title (Year) S01E02" — the display name used by default templates. */
export function displayName(e: NotifyEvent): string {
  return [e.title, e.year ? `(${e.year})` : '', e.episode ?? ''].filter(Boolean).join(' ');
}

function fields(e: NotifyEvent): Record<string, string> {
  const out: Record<string, string> = { name: displayName(e) };
  for (const [k, v] of Object.entries(e)) if (v !== undefined && v !== null) out[k] = String(v);
  return out;
}

/**
 * Replace `{{field}}` placeholders in a single pass (substituted values are never re-expanded).
 * Unknown or missing fields render empty; a line whose placeholders are all empty is dropped.
 * `escape` is applied to substituted values only (e.g. HTML escaping for Telegram).
 */
export function renderText(text: string, event: NotifyEvent, escape: (s: string) => string = (s) => s): string {
  const f = fields(event);
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    let used = 0;
    let filled = 0;
    const out = line.replace(PLACEHOLDER, (_m, key: string) => {
      used++;
      const v = Object.hasOwn(f, key) ? f[key]! : '';
      if (v) filled++;
      return escape(v);
    });
    if (used > 0 && filled === 0) continue;
    lines.push(out);
  }
  return lines.join('\n').trim();
}

export function render(template: Template, event: NotifyEvent, escape?: (s: string) => string): Rendered {
  return { title: renderText(template.title, event, escape), body: renderText(template.body, event, escape) };
}

export const defaultTemplates: Record<EventType, Template> = {
  grabbed: { title: 'Downloading {{name}}', body: '{{name}} was found and sent to the download client.\nQuality: {{quality}}' },
  imported: { title: '{{name}} is ready', body: '{{name}} was added to your library.\nQuality: {{quality}}' },
  upgraded: { title: '{{name}} was upgraded', body: 'A better copy of {{name}} replaced the old one.\nQuality: {{quality}}' },
  failed: { title: 'Download failed: {{name}}', body: "{{name}} couldn't be downloaded.\nReason: {{message}}" },
  'request.created': { title: 'New request: {{name}}', body: '{{name}} was requested.\nRequested by: {{user}}' },
  'request.approved': { title: 'Request approved: {{name}}', body: 'The request for {{name}} was approved and will download soon.' },
  'request.declined': { title: 'Request declined: {{name}}', body: 'The request for {{name}} was declined.\nReason: {{message}}' },
  'request.available': { title: '{{name}} is available', body: '{{name}} is now in your library and ready to enjoy.' },
  'issue.created': { title: 'New issue: {{name}}', body: 'A problem was reported with {{name}}.\nReported by: {{user}}\nDetails: {{message}}' },
  'issue.resolved': { title: 'Issue resolved: {{name}}', body: 'The problem reported with {{name}} was fixed.\nNote: {{message}}' },
  health: { title: 'Health check: {{title}}', body: '{{message}}' },
  test: { title: 'Test notification from MUSE', body: 'If you can see this, notifications are working.' },
};

const SAMPLES: Record<'movie' | 'series' | 'album', NotifyEvent> = {
  movie: { type: 'test', kind: 'movie', title: 'Arrival', year: 2016, quality: 'Bluray-1080p' },
  series: { type: 'test', kind: 'series', title: 'Severance', year: 2022, episode: 'S02E01', quality: 'WEB-DL 2160p' },
  album: { type: 'test', kind: 'album', title: 'Random Access Memories', year: 2013, quality: 'FLAC' },
};

/** A realistic example event for previewing templates of the given type. */
export function sampleEvent(type: EventType): NotifyEvent {
  const base = type.startsWith('request.') || type.startsWith('issue.') ? SAMPLES.movie : SAMPLES.series;
  const e: NotifyEvent = { ...base, type, imageUrl: 'https://image.tmdb.org/t/p/w500/sample.jpg', url: 'http://muse.local/works/sample' };
  if (type.startsWith('request.') || type.startsWith('issue.')) e.user = 'Alex';
  if (type === 'failed') e.message = 'The download client reported the file as damaged.';
  if (type === 'request.declined') e.message = 'Already in the library.';
  if (type === 'issue.created') e.message = 'Audio is out of sync.';
  if (type === 'health') Object.assign(e, { title: 'Download client unreachable', message: "MUSE can't reach qBittorrent.", kind: undefined, year: undefined, episode: undefined, quality: undefined });
  if (type === 'test') return { type: 'test', title: 'Test' };
  return e;
}

export function preview(template: Template, eventOrType: NotifyEvent | EventType): Rendered {
  return render(template, typeof eventOrType === 'string' ? sampleEvent(eventOrType) : eventOrType);
}
