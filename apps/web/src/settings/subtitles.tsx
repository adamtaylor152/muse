import { useId, useState } from 'react';
import { api, useApi } from '../api.ts';
import { toast } from '../library.ts';
import { LoadError, Panel, SettingSwitch, StatusPill } from '../settings-primitives.tsx';

const SUB_LANGS: [string, string][] = [['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['ja', 'Japanese'], ['pt', 'Portuguese'], ['it', 'Italian'], ['ko', 'Korean']];
type SubPolicyRes = { enabled: boolean; languages: string[]; fix4kBurnIn: boolean; hearingImpaired: boolean; autoClean?: boolean; configured: boolean; source?: 'aggregator' | 'direct' | 'none'; providers?: { name: string; available: boolean }[] };

export function SubtitlesPanel() {
  const { data, error, reload } = useApi<SubPolicyRes>('/settings/subtitles');
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const langLabelId = useId();
  if (!data) return error ? <Panel title="Automatic subtitles" bare><LoadError what="subtitle settings" error={error} retry={reload} /></Panel> : null;
  const save = async (patch: Partial<SubPolicyRes>) => {
    setBusy(true);
    try {
      await api('/settings/subtitles', { method: 'PUT', json: patch });
      reload();
      toast('Saved subtitle settings.');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const toggleLang = (code: string) => {
    const has = data.languages.includes(code);
    const next = has ? data.languages.filter((l) => l !== code) : [...data.languages, code];
    if (!next.length) return;
    void save({ languages: next });
  };
  const runNow = async () => {
    setSyncing(true);
    try {
      const r = await api<{ scanned: number; downloaded: number; skipped: number }>('/subtitles/sync', { json: {} });
      toast(`Scanned ${r.scanned} ${r.scanned === 1 ? 'file' : 'files'}: downloaded ${r.downloaded} SRT ${r.downloaded === 1 ? 'subtitle' : 'subtitles'}.`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSyncing(false);
    }
  };
  return (
    <Panel
      title="Automatic subtitles" bare
      lede="Muse 360 downloads SRT subtitles after each import, and checks the library for missing ones through the day."
      badge={<StatusPill tone={data.configured ? (data.enabled ? 'ok' : 'muted') : 'warn'}>{data.source === 'aggregator' || data.configured ? (data.enabled ? 'On' : 'Off') : 'Key needed'}</StatusPill>}
      actions={
        <button type="button" className="pill pill-glass" disabled={syncing || !data.configured} onClick={() => void runNow()}>
          {syncing ? 'Scanning…' : 'Find missing subtitles'}
        </button>
      }
    >
      {!data.configured && (
        <div className="callout callout-warn">
          <strong>OpenSubtitles key needed</strong>
          <p className="muted">Add your OpenSubtitles API key in <a href="#/settings?s=keys" className="link-btn">Settings → Metadata keys</a> (or set <code>OPENSUBTITLES_API_KEY</code>) to turn on subtitle downloads.</p>
        </div>
      )}
      <div className="settings-list">
        <SettingSwitch
          name="enabled"
          label="Automatically fetch missing SRT subtitles"
          hint="Runs right after each import. How often the whole library is checked is set under Health and tasks."
          checked={data.enabled}
          disabled={busy}
          onChange={(on) => void save({ enabled: on })}
        />
        <div className="setting-row setting-row-block" data-setting="languages">
          <div className="setting-row-main">
            <span className="setting-row-title" id={langLabelId}>Languages</span>
            <small>Each language you pick is saved as its own <code>.srt</code> file beside the video.</small>
          </div>
          <div className="chips" role="group" aria-labelledby={langLabelId}>
            {SUB_LANGS.map(([code, label]) => (
              <button key={code} type="button" aria-pressed={data.languages.includes(code)} disabled={busy} onClick={() => toggleLang(code)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <SettingSwitch
          name="fix4kBurnIn"
          label="Use SRT instead of image subtitles on 4K titles"
          hint="Image subtitles (PGS, ASS) can force a 4K HDR video to be transcoded."
          checked={data.fix4kBurnIn}
          disabled={busy}
          onChange={(on) => void save({ fix4kBurnIn: on })}
        />
        <SettingSwitch
          name="autoClean"
          label="Remove sound descriptions and adverts from downloaded subtitles"
          hint="Takes out bracketed tags like [music playing] and lines added by uploaders."
          checked={Boolean(data.autoClean)}
          disabled={busy}
          onChange={(on) => void save({ autoClean: on })}
        />
        <SettingSwitch
          name="hearingImpaired"
          label="Prefer subtitles for the deaf and hard of hearing (SDH)"
          hint="These include speaker labels and sound descriptions."
          checked={data.hearingImpaired}
          disabled={busy}
          onChange={(on) => void save({ hearingImpaired: on })}
        />
      </div>
    </Panel>
  );
}
