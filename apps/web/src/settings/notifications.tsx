import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { canDo, useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { clean, Form, Panel, StatusPill, type Field } from '../settings-primitives.tsx';
import { del } from './shared.ts';

// ---------- Notifications ----------
const CHANNELS: Record<string, { label: string; fields: Field[] }> = {
  discord: { label: 'Discord', fields: [{ name: 'webhookUrl', label: 'Webhook URL', type: 'url', required: true }] },
  ntfy: { label: 'ntfy', fields: [{ name: 'serverUrl', label: 'Server', type: 'url', placeholder: 'https://ntfy.sh' }, { name: 'topic', label: 'Topic', required: true }, { name: 'token', label: 'Access token', type: 'password' }] },
  telegram: { label: 'Telegram', fields: [{ name: 'botToken', label: 'Bot token', type: 'password', required: true }, { name: 'chatId', label: 'Chat ID', required: true }] },
  pushover: { label: 'Pushover', fields: [{ name: 'appToken', label: 'App token', type: 'password', required: true }, { name: 'userKey', label: 'User key', required: true }] },
  email: { label: 'Email', fields: [{ name: 'host', label: 'SMTP server', required: true }, { name: 'port', label: 'Port', type: 'number', placeholder: '587' }, { name: 'username', label: 'Username' }, { name: 'password', label: 'Password', type: 'password' }, { name: 'from', label: 'From', required: true }, { name: 'to', label: 'To (comma separated)', required: true }] },
  webhook: { label: 'Webhook', fields: [{ name: 'url', label: 'URL', type: 'url', required: true }] },
  apprise: { label: 'Apprise', fields: [{ name: 'serverUrl', label: 'Apprise server', type: 'url', required: true }, { name: 'urls', label: 'Notification URLs' }] },
};
const EVENT_LABEL: Record<string, string> = {
  grabbed: 'Download started', imported: 'Ready to watch', upgraded: 'Upgraded to better quality', failed: 'Download failed',
  'request.created': 'New request', 'request.approved': 'Request approved', 'request.declined': 'Request declined', 'request.available': 'Request ready on Plex',
  'issue.created': 'Problem reported', 'issue.resolved': 'Problem fixed', health: 'Something needs attention',
  'playback.started': 'Playback started', 'playback.transcode': 'Video transcoding alert', 'playback.concurrent': 'Too many concurrent streams', 'media.digest': 'Weekly “Recently added” digest',
};

const ESSENTIAL_EVENTS = ['imported', 'failed', 'request.created', 'request.available', 'health'];

type PlaybackPolicyCfg = {
  concurrentLimit: number; enforceConcurrent: boolean; autoStopPausedMinutes: number; pausedMessage: string;
  guard4kTranscode: 'off' | 'alert' | 'grab1080p' | 'stop'; transcode4kMessage: string; exemptUserIds: string[]; dryRun: boolean;
};

export function PlaybackPolicies() {
  const { data, reload } = useApi<PlaybackPolicyCfg>('/settings/playback');
  const { data: users } = useApi<{ id: string; username: string }[]>('/users');
  const [exemptBusy, setExemptBusy] = useState(false);
  if (!data) return null;
  const { exemptUserIds: _exemptUserIds, ...policyFields } = data;
  const toggleExempt = async (uid: string) => {
    if (exemptBusy) return;
    setExemptBusy(true);
    try {
      const next = data.exemptUserIds.includes(uid) ? data.exemptUserIds.filter((x) => x !== uid) : [...data.exemptUserIds, uid];
      await api('/settings/playback', { method: 'PUT', json: { exemptUserIds: next } });
      await reload();
      toast('Updated exempt users.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setExemptBusy(false);
    }
  };
  return (
    <Panel
      title="Automated stream policies" bare
      lede="Automatically handle long-paused streams, 4K transcodes, or concurrent stream limits on Plex. Leave Dry run on to preview actions in Activity before stopping streams."
      badge={data.dryRun ? <StatusPill tone="warn">Dry run</StatusPill> : <StatusPill tone="ok">Enforcing</StatusPill>}
    >
      <Form
        key={JSON.stringify(policyFields)}
        submit="Save stream policies"
        initial={{
          dryRun: data.dryRun ? 'true' : '',
          concurrentLimit: String(data.concurrentLimit || ''),
          enforceConcurrent: data.enforceConcurrent ? 'true' : '',
          autoStopPausedMinutes: String(data.autoStopPausedMinutes || ''),
          pausedMessage: data.pausedMessage,
          guard4kTranscode: data.guard4kTranscode,
          transcode4kMessage: data.transcode4kMessage,
        }}
        fields={[
          { group: 'Safety', name: 'dryRun', label: 'Dry run (log & alert only — don’t actually stop streams)', type: 'checkbox', hint: 'Recommended while tuning thresholds.' },
          { group: 'Paused streams', name: 'autoStopPausedMinutes', label: 'Auto-stop streams paused longer than', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Frees up transcode slots and server RAM.' },
          { name: 'pausedMessage', label: 'Paused-stream message shown on Plex' },
          {
            group: '4K transcode guard',
            name: 'guard4kTranscode',
            label: 'When a remote 4K video transcode starts',
            type: 'select',
            options: [
              ['off', 'Do nothing'],
              ['alert', 'Alert only'],
              ['grab1080p', 'Automatically add a 1080p extra copy & search'],
              ['stop', 'Auto-stop stream with a message'],
            ],
          },
          { name: 'transcode4kMessage', label: '4K transcode message shown on Plex' },
          { group: 'Concurrent streams', name: 'concurrentLimit', label: 'Concurrent streams per person limit', type: 'number', unit: 'streams', zero: 'Off' },
          { name: 'enforceConcurrent', label: 'Auto-stop streams over the concurrent limit', type: 'checkbox' },
        ]}
        onSubmit={async (v) => {
          await api('/settings/playback', {
            method: 'PUT',
            json: {
              dryRun: v.dryRun === 'true',
              concurrentLimit: Math.max(0, Number(v.concurrentLimit) || 0),
              enforceConcurrent: v.enforceConcurrent === 'true',
              autoStopPausedMinutes: Math.max(0, Number(v.autoStopPausedMinutes) || 0),
              pausedMessage: v.pausedMessage,
              guard4kTranscode: v.guard4kTranscode as PlaybackPolicyCfg['guard4kTranscode'],
              transcode4kMessage: v.transcode4kMessage,
            },
          });
          toast('Saved stream policies.');
          reload();
        }}
      />
      {users && users.length > 0 && (
        <div className="panel-sub">
          <div className="setting-row-main">
            <h3 className="sub-label">VIP / exempt from auto-stop</h3>
            <small className="muted">Selected people are never automatically stopped by stream policies.</small>
          </div>
          <div className="chips" role="group" aria-label="Exempt users">
            {users.map((u) => (
              <button key={u.id} type="button" disabled={exemptBusy} aria-pressed={data.exemptUserIds.includes(u.id)} onClick={() => void toggleExempt(u.id)}>
                {u.username}
              </button>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

export function Notifications() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, reload } = useApi<{ id: string; name: string; kind: string; eventTypes: string[] }[]>('/notifications');
  const [kind, setKind] = useState<string>();
  const [events, setEvents] = useState<string[]>(ESSENTIAL_EVENTS);
  const allEventKeys = Object.keys(EVENT_LABEL);
  const toConfig = (v: Record<string, string>) => ({ type: kind, ...clean(v), ...(v.port ? { port: Number(v.port) } : {}), ...(kind === 'email' ? { to: v.to!.split(',').map((s) => s.trim()) } : {}) });
  return (
    <>
    <Panel title="Notifications" bare lede={admin ? 'Tell people when something is ready on Plex, transcoding, failed or needs a decision. Muse 360 sends a test message before saving.' : 'Turn on browser notifications for your requests and ready titles.'}>
      {data && data.length > 0 ? (
        <ul className="rows">
          {data.map((c) => (
            <li key={c.id} className="row">
              <div className="row-main">
                <span className="row-title">
                  {c.name}
                  <StatusPill tone="info">{CHANNELS[c.kind]?.label ?? c.kind}</StatusPill>
                </span>
                <small className="muted">{c.eventTypes.map((e) => EVENT_LABEL[e] ?? e).join(', ')}</small>
              </div>
              {admin && (
                <div className="row-actions">
                  <button className="pill pill-glass pill-danger" onClick={() => del(`/notifications/${c.id}`, c.name, reload)}>Remove</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : data && admin ? (
        <div className="settings-empty">
          <p>No notification channels configured yet. Turn on browser push alerts or add Discord, ntfy, Telegram, Pushover, Email, Webhook, or Apprise below.</p>
        </div>
      ) : null}

      <div className="settings-list">
        <div className="setting-row">
          <div className="setting-row-main">
            <span className="setting-row-title">Browser notifications</span>
            <small className="muted">Receive native desktop or mobile notifications on this device.</small>
          </div>
          <BrowserPush onDone={reload} />
        </div>
      </div>

      {admin && (
      <div className="panel-sub">
        <h3 className="sub-label">Add a notification channel</h3>
        <div className="chips" role="group" aria-label="Add a channel">
          {Object.entries(CHANNELS).map(([id, c]) => <button key={id} aria-pressed={kind === id} onClick={() => setKind(kind === id ? undefined : id)}>{c.label}</button>)}
        </div>
        {kind && (
          <div className="settings-subcard">
            <div className="subcard-head">
              <strong>Add {CHANNELS[kind]!.label}</strong>
            </div>
            <div className="settings-stack">
              <div className="checks-head">
                <span className="sub-label">Send a message when ({events.length} selected)</span>
                <div className="checks-quick">
                  <button type="button" onClick={() => setEvents(allEventKeys)}>All</button>
                  <button type="button" onClick={() => setEvents(ESSENTIAL_EVENTS)}>Essential</button>
                  <button type="button" onClick={() => setEvents([])}>None</button>
                </div>
              </div>
              <fieldset className="checks-grid">
                <legend className="sr-only">Send a message when</legend>
                {Object.entries(EVENT_LABEL).map(([e, l]) => (
                  <label key={e} className="switch small"><input type="checkbox" checked={events.includes(e)} onChange={(x) => setEvents(x.target.checked ? [...events, e] : events.filter((y) => y !== e))} /> <span>{l}</span></label>
                ))}
              </fieldset>
            </div>
            <Form key={kind} submit="Send test and save" onCancel={() => setKind(undefined)} initial={{ name: CHANNELS[kind]!.label }} fields={[{ name: 'name', label: 'Name', required: true }, ...CHANNELS[kind]!.fields]}
              onSubmit={async ({ name, ...v }) => { await api('/notifications', { json: { name, config: toConfig(v), eventTypes: events } }); toast('Test sent and saved.'); setKind(undefined); reload(); }} />
          </div>
        )}
      </div>
      )}
    </Panel>
    </>
  );
}

/** Web push for this browser: service worker + VAPID key from the server. */
export function BrowserPush({ onDone }: { onDone?: () => void }) {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window;
  const [state, setState] = useState<'idle' | 'busy' | 'on'>('idle');
  if (!supported) return <StatusPill tone="muted">Unavailable in this browser</StatusPill>;
  const turnOn = async () => {
    setState('busy');
    try {
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in your browser’s site settings.');
      const reg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      const { publicKey } = await api<{ publicKey: string }>('/push/key');
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
      await api('/push/subscribe', { json: { subscription: sub.toJSON() } });
      setState('on');
      toast('Notifications are on for this browser.');
      onDone?.();
    } catch (e) {
      setState('idle');
      toast((e as Error).message);
    }
  };
  return state === 'on' ? <StatusPill tone="ok">Enabled on this browser</StatusPill>
    : <button className="pill pill-glass pill-sm" disabled={state === 'busy'} onClick={turnOn}>{state === 'busy' ? 'Enabling…' : 'Turn on notifications in this browser'}</button>;
}
