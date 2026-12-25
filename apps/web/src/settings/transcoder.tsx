// Settings → Playback → Transcoder: how Muse converts video that a device cannot play as it is
// (GET/PUT /api/settings/transcoder, and its detect and test routes). Admin only.
import { useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { useEvery } from './dashboard.tsx';
import { LoadError, Panel, SettingRow, SettingSwitch, StatusPill } from '../settings-primitives.tsx';

type Encoder = { id: string; name: string; ok: boolean; error: string | null };
type Settings = {
  maxConcurrent: number; hardware: string; encoders: Encoder[]; using: string | null;
  tonemap: boolean; preset: string; throttle: boolean; keepBehindSec: number;
  canTonemap: boolean; tempDir: string; tempBytes: number;
};
type Tested = { ok: boolean; encoder: string | null; name: string; fps: number | null; error: string | null; fellBack: { name: string; error: string } | null };

const PRESETS: [string, string][] = [['ultrafast', 'Fastest, roughest picture'], ['superfast', 'Very fast'], ['veryfast', 'Fast (recommended)'], ['faster', 'Balanced'], ['fast', 'Better picture'], ['medium', 'Best picture, heaviest']];
const KEEP: [number, string][] = [[60, '1 minute'], [300, '5 minutes'], [900, '15 minutes']];
const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** Every server converting now, as they may share one machine. Muse's own are what counts towards the limit: sound only or repackaging included. */
function ConvertingNow({ allowed }: { allowed: number }) {
  const mine = useApi<{ state: string }[]>('/video/transcodes');
  const live = useApi<{ serverId: string | null; serverName: string; decision: string | null }[]>('/now-playing');
  useEvery(5000, mine.reload, live.reload);
  const here = (mine.data ?? []).filter((c) => c.state === 'converting' || c.state === 'ahead').length;
  const others = [...Map.groupBy((live.data ?? []).filter((s) => s.serverId && s.decision === 'transcode'), (s) => s.serverId).values()].map((s) => `${s.length} on ${s[0]!.serverName}`);
  return (
    <SettingRow
      name="converting" label="Converting now"
      hint="Plex, Jellyfin and Emby convert their own streams and are not held to the limit below. If they run on this machine, leave room for them."
      control={(ids) => <output {...ids}>{mine.data ? [`${here} of ${allowed} here`, ...others].join(', ') : mine.error ? 'Could not be read' : ''}</output>} />
  );
}

export function TranscoderSettings() {
  const { data, error, reload } = useApi<Settings>('/settings/transcoder');
  const [busy, setBusy] = useState<'detect' | 'test' | null>(null);
  const [tested, setTested] = useState<Tested | null>(null);
  if (!data) return <Panel title="Transcoder" bare>{error ? <LoadError what="the transcoder settings" error={error} retry={reload} /> : null}</Panel>;

  const save = async (json: Partial<Settings>) => {
    try { await api('/settings/transcoder', { method: 'PUT', json }); } catch (e) { toast((e as Error).message); }
    setTested(null);
    void reload();
  };
  const run = async (what: 'detect' | 'test') => {
    setBusy(what);
    try {
      const answer = await api<Tested>(`/settings/transcoder/${what}`, { method: 'POST' });
      setTested(what === 'test' ? answer : null);
      await reload();
    } catch (e) { toast((e as Error).message); } finally { setBusy(null); }
  };
  const using = data.encoders.find((e) => e.id === data.using);
  const broken = data.encoders.filter((e) => !e.ok);
  const numbers = [...new Set([1, 2, 3, 4, 6, 8, data.maxConcurrent])].sort((a, b) => a - b);

  return (
    <>
      <Panel title="Transcoder" bare>
        <SettingRow
          name="hardware" label="Hardware acceleration"
          hint="Converting video on the graphics chip is far lighter on the processor. If it fails on a stream, Muse carries on in software."
          control={(ids) => (
            <select {...ids} value={data.hardware} onChange={(e) => void save({ hardware: e.target.value })}>
              <option value="auto">Automatic</option>
              <option value="off">Off</option>
              {!['auto', 'off'].includes(data.hardware) && !data.encoders.some((e) => e.id === data.hardware) && <option value={data.hardware}>{data.hardware} (not on this machine)</option>}
              {data.encoders.map((e) => <option key={e.id} value={e.id} disabled={!e.ok && data.hardware !== e.id}>{e.name}{e.ok ? '' : ' (not working)'}</option>)}
            </select>
          )} />
        <SettingRow
          name="encoders" label="What this machine has"
          state={using ? <StatusPill tone="ok">Using {using.name}</StatusPill> : <StatusPill>Using software</StatusPill>}
          hint={data.encoders.length === 0 ? 'No hardware encoder was found, so video is converted in software.' : <>
            {data.encoders.filter((e) => e.ok).map((e) => e.name).join(', ') || 'None that work.'}
            {broken.map((e) => <span key={e.id}><br />{e.name} does not work: {e.error}</span>)}
          </>}
          control={(ids) => <button {...ids} type="button" aria-label="Check again for hardware" className="pill pill-glass" disabled={busy !== null} onClick={() => void run('detect')}>{busy === 'detect' ? 'Checking…' : 'Check again'}</button>} />
        <SettingRow
          name="test" label="Test it"
          state={tested && <StatusPill tone={!tested.ok ? 'bad' : tested.fellBack ? 'warn' : 'ok'}>{!tested.ok ? 'Failed' : tested.fellBack ? 'Fell back to software' : 'Works'}</StatusPill>}
          hint={<span role="status">{!tested ? 'Converts two seconds of test video the way a stream would be converted now, and says what did the work.'
            : !tested.ok ? `The test could not be converted: ${tested.error}`
            : <>Converted with {tested.name}, at {tested.fps} frames a second or better.{tested.fellBack && <><br />{tested.fellBack.name} failed first: {tested.fellBack.error}</>}</>}</span>}
          control={(ids) => <button {...ids} type="button" aria-label="Run a test" className="pill pill-glass" disabled={busy !== null} onClick={() => void run('test')}>{busy === 'test' ? 'Testing…' : 'Run a test'}</button>} />
      </Panel>
      <Panel title="Converting">
        <ConvertingNow allowed={data.maxConcurrent} />
        <SettingRow
          name="maxConcurrent" label="Streams converted at once"
          hint="When this many are being converted, the next person is asked to try again in a moment. Files that play as they are do not count."
          control={(ids) => <select {...ids} value={data.maxConcurrent} onChange={(e) => void save({ maxConcurrent: Number(e.target.value) })}>{numbers.map((n) => <option key={n} value={n}>{n}</option>)}</select>} />
        <SettingRow
          name="preset" label="Speed in software"
          hint="Used when video is converted without a graphics chip. Slower gives a better picture at the same size and works the processor harder. Streams already playing keep the speed they started with."
          control={(ids) => <select {...ids} value={data.preset} onChange={(e) => void save({ preset: e.target.value })}>{PRESETS.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select>} />
        <SettingSwitch
          name="tonemap" label="Convert HDR colours for ordinary screens" checked={data.tonemap && data.canTonemap} disabled={!data.canTonemap}
          hint={data.canTonemap ? 'An HDR film converted for a screen that is not HDR keeps its proper colours. Turned off, converting is lighter but the picture looks washed out.'
            : 'The ffmpeg on this machine cannot do this (it was built without zimg), so converted HDR looks washed out. Muse’s own Docker image can.'}
          onChange={(on) => void save({ tonemap: on })} />
      </Panel>
      <Panel title="Temporary files">
        <SettingSwitch
          name="throttle" label="Stay just ahead of the viewer" checked={data.throttle}
          hint="Muse converts about two minutes ahead and then waits. Turned off, it converts the rest of the film as fast as it can, which takes more disk space."
          onChange={(on) => void save({ throttle: on })} />
        <SettingRow
          name="keepBehindSec" label="Keep behind the viewer"
          hint="How much video that was already watched is kept, so skipping back is instant."
          control={(ids) => (
            <select {...ids} value={data.keepBehindSec} onChange={(e) => void save({ keepBehindSec: Number(e.target.value) })}>
              {!KEEP.some(([v]) => v === data.keepBehindSec) && <option value={data.keepBehindSec}>{data.keepBehindSec} seconds</option>}
              {KEEP.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
            </select>
          )} />
        <SettingRow
          name="tempDir" label="Folder"
          hint={<><code style={{ overflowWrap: 'anywhere' }}>{data.tempDir}</code><br />Emptied when a stream ends and when Muse starts. Set it with MUSE_TRANSCODE_DIR, on a fast disk with room for a few films.</>}
          control={(ids) => <output {...ids}>{size(data.tempBytes)} in use</output>} />
      </Panel>
    </>
  );
}
