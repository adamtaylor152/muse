import { useId, useState } from 'react';
import { api, useApi } from '../api.ts';
import { canDo, useMe } from '../auth.tsx';
import { toast } from '../library.ts';
import { Advanced, clean, Empty, Form, LoadError, Panel, SettingRow, SettingSwitch, StatusPill, type Field } from '../settings-primitives.tsx';
import { del } from './shared.ts';

// ---------- Notifications ----------
const CHANNELS: Record<string, { label: string; fields: Field[] }> = {
  discord: { label: 'Discord', fields: [{ name: 'webhookUrl', label: 'Webhook URL', type: 'url', required: true }] },
  ntfy: { label: 'ntfy', fields: [{ name: 'serverUrl', label: 'Server', type: 'url', placeholder: 'https://ntfy.sh' }, { name: 'topic', label: 'Topic', required: true }, { name: 'token', label: 'Access token', type: 'password' }] },
  telegram: { label: 'Telegram', fields: [{ name: 'botToken', label: 'Bot token', type: 'password', required: true }, { name: 'chatId', label: 'Chat ID', required: true }] },
  pushover: { label: 'Pushover', fields: [{ name: 'appToken', label: 'App token', type: 'password', required: true }, { name: 'userKey', label: 'User key', required: true }] },
  email: { label: 'Email', fields: [{ name: 'host', label: 'SMTP server', required: true }, { name: 'port', label: 'Port', type: 'number', placeholder: '587' }, { name: 'username', label: 'Username' }, { name: 'password', label: 'Password', type: 'password' }, { name: 'from', label: 'From', required: true }, { name: 'to', label: 'To', required: true, hint: 'Separate several addresses with commas.' }] },
  webhook: { label: 'Webhook', fields: [{ name: 'url', label: 'URL', type: 'url', required: true }] },
  apprise: { label: 'Apprise', fields: [{ name: 'serverUrl', label: 'Apprise server', type: 'url', required: true }, { name: 'urls', label: 'Notification URLs' }] },
};
const EVENT_LABEL: Record<string, string> = {
  grabbed: 'Download started', imported: 'Ready to watch', upgraded: 'Upgraded to better quality', failed: 'Download failed',
  'request.created': 'New request', 'request.approved': 'Request approved', 'request.declined': 'Request declined', 'request.available': 'Request ready on Plex',
  'issue.created': 'Problem reported', 'issue.resolved': 'Problem fixed', health: 'Something needs attention',
  'playback.started': 'Playback started', 'playback.transcode': 'Video is being transcoded', 'playback.concurrent': 'Too many streams at once', 'media.digest': 'Weekly “Recently added” digest',
};

const ESSENTIAL_EVENTS = ['imported', 'failed', 'request.created', 'request.available', 'health'];

type PlaybackPolicyCfg = {
  concurrentLimit: number; enforceConcurrent: boolean; autoStopPausedMinutes: number; pausedMessage: string;
  guard4kTranscode: 'off' | 'alert' | 'grab1080p' | 'stop'; transcode4kMessage: string; exemptUserIds: string[]; dryRun: boolean;
};

export function PlaybackPolicies() {
  const { data, error, reload } = useApi<PlaybackPolicyCfg>('/settings/playback');
  const { data: users } = useApi<{ id: string; username: string }[]>('/users');
  const [exemptBusy, setExemptBusy] = useState(false);
  const lede = 'Stop long-paused streams, remote 4K transcodes and extra streams on Plex.';
  if (!data) return error ? <Panel title="Automated stream policies" bare lede={lede}><LoadError what="stream policies" error={error} retry={reload} /></Panel> : null;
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
      lede={lede}
      badge={data.dryRun ? <StatusPill tone="warn">Dry run</StatusPill> : <StatusPill tone="ok">Enforcing</StatusPill>}
    >
      <Form
        key={JSON.stringify(policyFields)}
        submit="Save changes"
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
          { group: 'Safety', name: 'dryRun', label: 'Dry run', type: 'checkbox', hint: 'Logs and alerts only, so you can check in Activity what would be stopped.' },
          { group: 'Paused streams', name: 'autoStopPausedMinutes', label: 'Stop streams paused longer than', type: 'number', unit: 'minutes', zero: 'Off', hint: 'Frees the transcoder and memory a paused stream holds.' },
          { name: 'pausedMessage', label: 'Message shown on Plex when a paused stream is stopped' },
          {
            group: '4K transcodes',
            name: 'guard4kTranscode',
            label: 'When a remote 4K video transcode starts',
            type: 'select',
            options: [
              ['off', 'Do nothing'],
              ['alert', 'Alert only'],
              ['grab1080p', 'Add a 1080p copy and search for it'],
              ['stop', 'Stop the stream with a message'],
            ],
          },
          { name: 'transcode4kMessage', label: 'Message shown on Plex when a 4K transcode is stopped' },
          { group: 'Streams at once', name: 'concurrentLimit', label: 'Most streams one person can run at once', type: 'number', unit: 'streams', zero: 'Off', hint: 'Muse 360 and your media servers are counted together.' },
          { name: 'enforceConcurrent', label: 'Stop streams over that limit', type: 'checkbox', hint: 'In Muse 360 the extra stream does not start, and the player says why.' },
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
        <>
          <h4 className="settings-subhead">People who are never stopped</h4>
          <div className="settings-list">
            {users.map((u) => (
              <SettingSwitch key={u.id} label={u.username} checked={data.exemptUserIds.includes(u.id)} disabled={exemptBusy} onChange={() => void toggleExempt(u.id)} />
            ))}
          </div>
        </>
      )}
    </Panel>
  );
}

export function Notifications() {
  const me = useMe();
  const admin = canDo(me, 'admin');
  const { data, error, reload } = useApi<{ id: string; name: string; kind: string; eventTypes: string[] }[]>('/notifications');
  const [kind, setKind] = useState<string>();
  const addLabelId = useId();
  const [events, setEvents] = useState<string[]>(ESSENTIAL_EVENTS);
  const allEventKeys = Object.keys(EVENT_LABEL);
  const toConfig = (v: Record<string, string>) => ({ type: kind, ...clean(v), ...(v.port ? { port: Number(v.port) } : {}), ...(kind === 'email' ? { to: v.to!.split(',').map((s) => s.trim()) } : {}) });
  return (
    <>
    <Panel title="Notifications" bare lede={admin ? 'Where Muse 360 sends a message when something is ready, fails or needs a decision.' : 'Turn on browser notifications for your requests and ready titles.'}>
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
                  <button type="button" className="pill pill-glass pill-sm pill-danger" onClick={() => del(`/notifications/${c.id}`, c.name, reload)}>Remove</button>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : data && admin ? (
        <Empty>No channels yet. Turn on browser notifications, or add a channel below.</Empty>
      ) : error && !data ? (
        <LoadError what="notification channels" error={error} retry={reload} />
      ) : null}

      <div className="settings-list">
        <SettingRow label="Browser notifications" hint="Shows notifications from Muse 360 on this device." control={() => <BrowserPush onDone={reload} />} />
        {/* The same "add one" row as Download clients and Plex and Jellyfin: a title, a hint, one button per kind. */}
        {admin && (
          <div className="setting-row setting-row-block">
            <div className="setting-row-main">
              <span className="setting-row-title" id={addLabelId}>Add a channel</span>
              <small>Pick where messages should go, then enter its details. Muse 360 sends a test before it saves.</small>
            </div>
            <div className="toolbar" role="group" aria-labelledby={addLabelId}>
              {Object.entries(CHANNELS).map(([id, c]) => <button key={id} type="button" className="pill pill-glass pill-sm" aria-expanded={kind === id} onClick={() => setKind(kind === id ? undefined : id)}>{c.label}</button>)}
            </div>
          </div>
        )}
      </div>

      {admin && kind && (
        <div className="settings-subcard">
          <div className="subcard-head">
            <strong>Add {CHANNELS[kind]!.label}</strong>
          </div>
          <Advanced label={`Messages to send: ${events.length} of ${allEventKeys.length}`}>
            <div className="toolbar" role="group" aria-label="Choose messages">
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setEvents(allEventKeys)}>All</button>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setEvents(ESSENTIAL_EVENTS)}>Essential</button>
              <button type="button" className="pill pill-glass pill-sm" onClick={() => setEvents([])}>None</button>
            </div>
            <div className="settings-list">
              {Object.entries(EVENT_LABEL).map(([e, l]) => (
                <SettingSwitch key={e} label={l} checked={events.includes(e)} onChange={(on) => setEvents(on ? [...events, e] : events.filter((y) => y !== e))} />
              ))}
            </div>
          </Advanced>
          <Form key={kind} submit="Send test and save" onCancel={() => setKind(undefined)} initial={{ name: CHANNELS[kind]!.label }} fields={[{ name: 'name', label: 'Name', required: true }, ...CHANNELS[kind]!.fields]}
            onSubmit={async ({ name, ...v }) => { await api('/notifications', { json: { name, config: toConfig(v), eventTypes: events } }); toast('Test sent and saved.'); setKind(undefined); reload(); }} />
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
  if (!supported) return <StatusPill tone="muted">Not supported in this browser</StatusPill>;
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
  return state === 'on' ? <StatusPill tone="ok">On in this browser</StatusPill>
    : <button type="button" className="pill pill-glass pill-sm" disabled={state === 'busy'} onClick={turnOn}>{state === 'busy' ? 'Turning on…' : 'Turn on in this browser'}</button>;
}
