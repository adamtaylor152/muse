import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ago, api, bytes, useApi } from '../api.ts';
import type { StreamInfo } from '../history.tsx';
import { toast } from '../library.ts';
import { Empty, KindTag, LoadError, Panel } from '../settings-primitives.tsx';

// Settings → Dashboard: what the server is doing now, as tables and lines. Every figure comes from a route that
// already serves another page; the page asks again every few seconds while it is open.

type Live = {
  id: string; serverId: string | null; serverName?: string; serverKind: string; name: string | null;
  mediaType: string; title: string; showTitle: string | null; season: number | null; episode: number | null;
  workId: string | null; state: string; positionMs: number; durationMs: number | null; decision: string | null;
  player: { title?: string; product?: string; platform?: string; local?: boolean } | null; stream?: StreamInfo | null;
};
type Scans = { folders: { rootId: string; path: string; state: 'queued' | 'running'; titles: number; done: number | null; total: number | null }[]; matching: number };
type Status = { disks?: { id: string; lowSpace: boolean }[]; tasks: { kind: string; label: string; lastStatus: string | null; lastFinishedAt: string | null; lastError: string | null; queued: number; running: number }[] };
type Storage = { roots: { id: string; path: string; kind: string; totalBytes: number; freeBytes: number; usedPct: number; trackedBytes: number; fileCount: number; accessible: boolean }[] };
type SignIn = { id: string; at: string; kind: 'sign-in' | 'sign-in-failed' | 'sign-out' | 'signed-out'; device: string | null; address: string | null; username: string | null };

const rate = (kbps: number | null | undefined) => (kbps == null ? '' : kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`);
/** A position in a title, as a player shows it: 1:04 or 1:02:09. */
const clock = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`;
};
const who = (n: Live) => n.name ?? 'Someone';
const what = (n: Live) => (n.showTitle ? `${n.showTitle}, S${n.season ?? '?'} E${n.episode ?? '?'}: ${n.title}` : n.title);
const HOW: Record<string, string> = {
  'direct play': 'Plays as it is', 'direct stream': 'Repackaged, not converted', remux: 'Repackaged, not converted',
  'transcode audio': 'Sound converted', transcode: 'Converted',
};
const SIGN_IN: Record<SignIn['kind'], string> = { 'sign-in': 'Signed in', 'sign-in-failed': 'Sign-in failed', 'sign-out': 'Signed out', 'signed-out': 'Signed out by an admin' };

/** Asks again every `ms` while the page is open and the tab is in front. */
export function useEvery(ms: number, ...reloads: (() => Promise<void>)[]) {
  useEffect(() => {
    // A reload cuts off the one before it, so a tick waits for an answer that is still on its way.
    const busy = new Set<() => Promise<void>>();
    const ask = (r: () => Promise<void>) => { if (busy.has(r)) return; busy.add(r); void r().finally(() => busy.delete(r)); };
    const t = setInterval(() => { if (!document.hidden) reloads.forEach(ask); }, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, reloads);
}

export function Dashboard() {
  const live = useApi<Live[]>('/now-playing');
  const scans = useApi<Scans>('/library/scans', ['activity']);
  const status = useApi<Status>('/system/status', ['activity']);
  const storage = useApi<Storage>('/storage/overview?orphans=0');
  const signIns = useApi<SignIn[]>('/activity/sign-ins?limit=12');
  useEvery(5000, live.reload, scans.reload);
  useEvery(30_000, status.reload, storage.reload, signIns.reload);

  // Stopping a stream tells the viewer why, so it asks for the message first; that step is also the confirmation.
  const [stopping, setStopping] = useState<Live>();
  const opener = useRef<HTMLElement | null>(null); // the Stop button that opened the form, to hand focus back
  const close = () => { setStopping(undefined); requestAnimationFrame(() => opener.current?.isConnected && opener.current.focus()); };
  const [message, setMessage] = useState('The server needs this stream to stop for a moment.');
  const [busy, setBusy] = useState(false);
  const stop = async (n: Live) => {
    setBusy(true);
    try {
      await api(`/now-playing/${n.serverId}/stop`, { json: { session: n.id, reason: message } });
      toast(`Stopped ${who(n)}’s stream of ${what(n)}.`);
      close();
      setTimeout(live.reload, 1500);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const tasks = (status.data?.tasks ?? []).filter((t) => t.running || t.queued > 0);
  const failed = (status.data?.tasks ?? []).filter((t) => t.lastStatus === 'failed');

  return (
    <>
      <Panel title="Streams" lede="Everything being watched or listened to now, on the servers connected to Muse 360.">
        {live.error && !live.data ? <LoadError what="streams" error={live.error} retry={live.reload} /> : !live.data?.length ? (
          <Empty>Nobody is watching or listening right now.</Empty>
        ) : (
          <div className="dash-scroll"><table className="data dash-table">
            <thead><tr><th>Title</th><th>Who and where</th><th>How it plays</th><th className="num">Bitrate</th><th>Progress</th><th><span className="sr-only">Stop</span></th></tr></thead>
            <tbody>
              {live.data.map((n) => {
                const where = [n.player?.title, n.serverName, n.stream?.location === 'wan' ? 'away from home' : null].filter(Boolean).join(', ');
                return (
                  <tr key={n.id}>
                    <td data-label="Title">{n.workId ? <Link to="/work/$id" params={{ id: n.workId }}>{what(n)}</Link> : what(n)}</td>
                    <td data-label="Who and where">{who(n)}{where && <small className="dash-sub">{where}</small>}</td>
                    <td data-label="How it plays">
                      {n.decision ? HOW[n.decision] ?? n.decision : 'Not reported'}
                    </td>
                    <td data-label="Bitrate" className="num nowrap">{rate(n.stream?.bandwidth) || <span className="muted">Not reported</span>}</td>
                    <td data-label="Progress" className="nowrap">
                      {n.durationMs ? `${clock(n.positionMs)} of ${clock(n.durationMs)}` : clock(n.positionMs)}
                      {n.state === 'paused' && <small className="dash-sub">Paused</small>}
                    </td>
                    <td className="dash-act">
                      <button className="pill pill-glass pill-sm" disabled={busy} aria-label={`Stop ${who(n)}’s stream of ${what(n)}`} onClick={(ev) => { opener.current = ev.currentTarget; setStopping(n); }}>Stop</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
        {stopping && (
          <form className="inline-form dash-stop" onSubmit={(e) => { e.preventDefault(); void stop(stopping); }}>
            <label className="grow">
              <span>Message {who(stopping)} sees when {what(stopping)} stops</span>
              <input value={message} maxLength={200} onChange={(e) => setMessage(e.target.value)} autoFocus />
            </label>
            <button className="pill pill-brand" disabled={busy}>{busy ? 'Stopping…' : 'Stop the stream'}</button>
            <button className="pill pill-glass" type="button" onClick={close}>Cancel</button>
          </form>
        )}
      </Panel>

      <Panel title="Scans and background tasks" actions={<Link className="link-btn" to="/settings" search={{ s: 'health' }}>All tasks</Link>}>
        {(status.error && !status.data) || (scans.error && !scans.data) ? <LoadError what="scans and tasks" error={(status.error ?? scans.error)!} retry={() => { void status.reload(); void scans.reload(); }} /> : !scans.data?.folders.length && !tasks.length && !scans.data?.matching ? (
          <Empty>Nothing is running in the background.</Empty>
        ) : (
          <ul className="rows dash-lines">
            {scans.data?.folders.map((f) => (
              <li key={f.rootId} className="row">
                <span className="row-main"><span className="row-title">Scanning <code>{f.path}</code></span></span>
                <span className="muted">{f.state === 'queued' || f.total == null ? 'Waiting to start' : `${f.done} of ${f.total} folders read, ${f.titles.toLocaleString()} ${f.titles === 1 ? 'title' : 'titles'} so far`}</span>
              </li>
            ))}
            {!!scans.data?.matching && (
              <li className="row">
                <span className="row-main"><span className="row-title">Fetching details and artwork</span></span>
                <span className="muted">{scans.data.matching.toLocaleString()} {scans.data.matching === 1 ? 'title' : 'titles'} to go</span>
              </li>
            )}
            {tasks.map((t) => (
              <li key={t.kind} className="row">
                <span className="row-main"><span className="row-title">{t.label}</span></span>
                <span className="muted">{t.running ? 'Running' : `Waiting, ${t.queued} queued`}</span>
              </li>
            ))}
          </ul>
        )}
        {failed.length > 0 && (
          <p className="settings-note s-problem">
            {failed.length === 1 ? `${failed[0]!.label} failed the last time it ran` : `${failed.length} tasks failed the last time they ran`}
            {failed.length === 1 && failed[0]!.lastError ? `: ${failed[0]!.lastError}` : '.'}
          </p>
        )}
      </Panel>

      <Panel title="Disk space" lede="Each library folder, what Muse 360 keeps in it, and what is left on its disk." actions={<Link className="link-btn" to="/settings" search={{ s: 'cleanup' }}>Storage and clean-up</Link>}>
        {storage.error && !storage.data ? <LoadError what="disk space" error={storage.error} retry={storage.reload} /> : !storage.data ? null : !storage.data.roots.length ? (
          <Empty action={<Link className="pill pill-brand" to="/settings" search={{ s: 'folders' }}>Add a folder</Link>}>No library folders yet.</Empty>
        ) : (
          <div className="dash-scroll"><table className="data dash-table">
            <thead><tr><th>Folder</th><th className="num">Files</th><th className="num">In the library</th><th className="num">Free on its disk</th><th className="num">Disk size</th></tr></thead>
            <tbody>
              {storage.data.roots.map((r) => {
                const low = Boolean(status.data?.disks?.find((d) => d.id === r.id)?.lowSpace);
                return (
                  <tr key={r.id}>
                    <td data-label="Folder"><span className="dash-folder"><KindTag kind={r.kind} /><code>{r.path}</code></span></td>
                    <td data-label="Files" className="num">{r.fileCount.toLocaleString()}</td>
                    <td data-label="In the library" className="num">{bytes(r.trackedBytes)}</td>
                    <td data-label="Free on its disk" className={`num${low || !r.accessible ? ' s-problem' : ''}`}>{r.accessible ? `${low ? 'Low: ' : ''}${bytes(r.freeBytes)} (${Math.round(100 - r.usedPct)}%)` : 'Folder unreachable'}</td>
                    <td data-label="Disk size" className="num muted">{r.accessible ? bytes(r.totalBytes) : ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
      </Panel>

      <Panel title="Recent sign-ins" actions={<Link className="link-btn" to="/settings" search={{ s: 'devices' }}>Devices and the full log</Link>}>
        {signIns.error && !signIns.data ? <LoadError what="sign-ins" error={signIns.error} retry={signIns.reload} /> : !signIns.data?.length ? (
          <Empty>No sign-ins recorded yet.</Empty>
        ) : (
          <div className="dash-scroll"><table className="data dash-table">
            <thead><tr><th>When</th><th>Who</th><th>What happened</th><th>Device</th><th>Address</th></tr></thead>
            <tbody>
              {signIns.data.map((e) => (
                <tr key={e.id}>
                  <td data-label="When"><time dateTime={e.at} title={new Date(e.at).toLocaleString()}>{ago(e.at)}</time></td>
                  <td data-label="Who">{e.username ?? <span className="muted">Unknown account</span>}</td>
                  <td data-label="What happened" className={e.kind === 'sign-in-failed' ? 's-problem' : undefined}>{SIGN_IN[e.kind] ?? e.kind}</td>
                  <td data-label="Device">{e.device ?? ''}</td>
                  <td data-label="Address"><code>{e.address ?? ''}</code></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </Panel>
    </>
  );
}
