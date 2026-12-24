// Settings → System → Network: whether Muse can be reached from outside the home, and the two switches that decide it.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';

type State = 'off' | 'reachable' | 'open' | 'no-public-address' | 'no-router' | 'local-only';
type Status = {
  settings: { portMapping: boolean; externalPort: number | null; register: boolean };
  cloud: boolean; state: State; message: string; help: string | null; port: number; localOnly: boolean;
  mapping: { protocol: string; externalPort: number; externalAddress: string | null } | null;
  ipv6: { addresses: string[]; firewallOpened: boolean };
  test: { at: string; reachable: boolean | null; reason: string | null } | null;
  tests: { tests: number; failed: number; lastFailure: { at: string; reason: string } | null };
  registered: { at: string; ok: boolean; error: string | null } | null;
};

const STATE: Record<State, [tone: 'ok' | 'warn' | 'bad' | 'info' | 'muted', word: string]> = {
  reachable: ['ok', 'Reachable directly'],
  open: ['info', 'Not tested yet'],
  off: ['muted', 'Off'],
  'no-router': ['warn', 'Router did not answer'],
  'no-public-address': ['bad', 'No public address'],
  'local-only': ['warn', 'This computer only'],
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function Network() {
  const { data, error, reload } = useApi<Status>('/network/remote-access');
  const [busy, setBusy] = useState<'save' | 'test' | null>(null);
  const [port, setPort] = useState<string | null>(null);
  if (!data) return error ? <Panel title="Remote access" bare><LoadError what="network settings" error={error} retry={reload} /></Panel> : null;

  const run = async (what: 'save' | 'test', call: () => Promise<unknown>) => {
    setBusy(what);
    try { await call(); await reload(); } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };
  const save = (json: Partial<Status['settings']>) => run('save', () => api('/network/remote-access', { method: 'PUT', json }));
  const savePort = () => {
    if (port === null) return;
    const n = port.trim() === '' ? null : Number(port);
    setPort(null);
    if (n !== null && !(Number.isInteger(n) && n >= 1 && n <= 65535)) return toast('A port is a number from 1 to 65535.');
    if (n !== data.settings.externalPort) void save({ externalPort: n });
  };
  const [tone, word] = STATE[data.state];
  const { test, tests, ipv6, registered } = data;

  return (
    <>
      <Panel title="Remote access" bare>
        <SettingRow
          name="reachability" label="Reaching Muse from outside your home"
          state={<StatusPill tone={tone}>{word}</StatusPill>}
          hint={<>
            {data.message}{data.help && <> {data.help}</>}
            <span role="status">{test && test.reachable !== true && test.reason && <><br />Last test, {when(test.at)}: {test.reason}</>}</span>
          </>}
          control={(ids) => (
            <button {...ids} type="button" className="pill pill-glass" aria-label={busy === 'test' ? 'Testing from outside' : 'Test from outside'} disabled={busy !== null || !data.cloud || data.state === 'local-only'} onClick={() => void run('test', () => api('/network/remote-access/test', { method: 'POST' }))}>
              {busy === 'test' ? 'Testing…' : 'Test from outside'}
            </button>
          )}
        />
        <SettingSwitch
          name="port-mapping" label="Open a port on the router automatically"
          hint="Muse asks your router to pass a port to it and keeps it open, so you do not have to set up port forwarding. People outside your home can then reach the Muse sign-in page, so every account needs a strong password."
          checked={data.settings.portMapping} disabled={busy !== null || data.localOnly}
          onChange={(on) => void save({ portMapping: on })}
        />
        <SettingRow
          name="external-port" label="Port you forwarded by hand"
          hint="Only if you set up port forwarding on the router yourself: the outside port that leads to Muse. Leave empty otherwise."
          control={(ids) => (
            <input {...ids} type="text" inputMode="numeric" maxLength={5} placeholder={String(data.port)} disabled={busy !== null}
              value={port ?? (data.settings.externalPort ?? '')} onChange={(e) => setPort(e.target.value)} onBlur={savePort}
              onKeyDown={(e) => { if (e.key === 'Enter') savePort(); }} />
          )}
        />
        <SettingRow
          name="ipv6" label="IPv6"
          hint={ipv6.addresses.length
            ? (ipv6.firewallOpened ? 'This computer has a public IPv6 address and your router lets connections in on it.' : 'This computer has a public IPv6 address. Your router may still block connections coming in on it; the test from outside shows whether it does.')
            : 'This computer has no public IPv6 address, so only IPv4 is used.'}
          control={(ids) => <output {...ids}>{ipv6.addresses.length ? <StatusPill tone="info">Available</StatusPill> : <StatusPill>Not available</StatusPill>}</output>}
        />
      </Panel>
      <Panel title="Finding this server away from home">
        <SettingSwitch
          name="register" label="Let Muse apps look up this server’s address"
          hint={<>
            Muse’s cloud keeps this server’s current address and port, so an app you paired at home can connect when you are away. Only the address, the port and this server’s id are kept. Nothing you watch passes through it.
            {!data.cloud && <><br />Muse’s cloud is turned off on this server.</>}
            {registered && <><br />{registered.ok ? `Address sent ${when(registered.at)}.` : registered.error}</>}
          </>}
          checked={data.settings.register} disabled={busy !== null || !data.cloud}
          onChange={(on) => void save({ register: on })}
        />
        <SettingRow
          name="failed-tests" label="Tests from outside that failed"
          hint={<>
            Counted on this server only, so you can see how often a direct connection does not work.
            {tests.lastFailure && <><br />Last failure, {when(tests.lastFailure.at)}: {tests.lastFailure.reason}</>}
          </>}
          control={(ids) => <output {...ids}>{tests.failed} of {tests.tests}</output>}
        />
      </Panel>
    </>
  );
}
